import { createHash } from 'node:crypto';
import fs, { type FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { captionLayerTimescale, type CaptionLayerFrameRate } from '@kcs/shared';
import { config } from '../config.js';
import type { CaptionLayerPlan } from './caption-layer-plan.js';
import { captionLayerPngPath, reportCaptionLayerProgress, startCaptionLayerProcess, type CaptionLayerOperation } from './caption-layer-render.js';
import { diskFreeBytes } from './video-export.js';

interface MovBox {
  type: string;
  data: number;
  end: number;
}

function invalidMov(reason: string) {
  return new Error(`Caption layer MOV verification failed: ${reason}.`);
}

async function readBytes(file: FileHandle, at: number, length: number, limit: number) {
  if (at + length > limit) throw invalidMov('a QuickTime box is truncated');
  const bytes = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, at + offset);
    if (!bytesRead) throw invalidMov('the file ended inside a QuickTime box');
    offset += bytesRead;
  }
  return bytes;
}

async function readBox(file: FileHandle, at: number, limit: number): Promise<MovBox> {
  const header = await readBytes(file, at, 8, limit);
  const type = header.toString('latin1', 4);
  let size = header.readUInt32BE(0);
  let headerSize = 8;
  if (size === 1) {
    const largeSize = (await readBytes(file, at + 8, 8, limit)).readBigUInt64BE();
    if (largeSize > BigInt(limit - at)) throw invalidMov('a QuickTime box exceeds its parent');
    size = Number(largeSize);
    headerSize += 8;
  } else if (size === 0) {
    size = limit - at;
  }
  if (type === 'uuid') headerSize += 16;
  if (size < headerSize || size > limit - at) throw invalidMov('a QuickTime box has an invalid size');
  return { type, data: at + headerSize, end: at + size };
}

async function requireBox(file: FileHandle, parent: Pick<MovBox, 'data' | 'end'>, type: string) {
  let found: MovBox | undefined;
  for (let at = parent.data; at < parent.end;) {
    const box = await readBox(file, at, parent.end);
    if (box.type === type) {
      if (found) throw invalidMov(`more than one ${type} box was found`);
      found = box;
    }
    at = box.end;
  }
  if (!found) throw invalidMov(`the ${type} box is missing`);
  return found;
}

async function sampleTable(file: FileHandle) {
  const { size } = await file.stat();
  if (!Number.isSafeInteger(size)) throw invalidMov('the file is too large to inspect');
  let parent: Pick<MovBox, 'data' | 'end'> = { data: 0, end: size };
  for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) parent = await requireBox(file, parent, type);
  return parent;
}

async function pngDepth(file: FileHandle, table: Pick<MovBox, 'data' | 'end'>, width: number, height: number) {
  const description = await requireBox(file, table, 'stsd');
  const header = await readBytes(file, description.data, 8, description.end);
  if (header.readUInt32BE(0) !== 0 || header.readUInt32BE(4) !== 1) {
    throw invalidMov('expected one PNG sample description');
  }
  const entry = await readBox(file, description.data + 8, description.end);
  if (entry.type !== 'png ' || entry.end !== description.end) throw invalidMov('the PNG sample description is invalid');
  // ImageDescription field offsets relative to the sample entry payload.
  const visual = await readBytes(file, entry.data, 78, entry.end);
  if (visual.readUInt16BE(24) !== width || visual.readUInt16BE(26) !== height) {
    throw invalidMov('the PNG sample dimensions do not match the caption layer');
  }
  const depth = visual.readUInt16BE(74);
  if (depth !== 24 && depth !== 32) throw invalidMov('the PNG sample depth is neither 24 nor 32');
  return { depth, at: entry.data + 74 };
}

export async function patchMovPngDepth24To32(filePath: string, width: number, height: number) {
  const file = await fs.open(filePath, 'r+');
  try {
    const { depth, at } = await pngDepth(file, await sampleTable(file), width, height);
    if (depth === 24) {
      const { bytesWritten } = await file.write(Buffer.from([0, 32]), 0, 2, at);
      if (bytesWritten !== 2) throw invalidMov('the PNG sample depth could not be written');
    }
  } finally {
    await file.close();
  }
}

interface CaptionLayerMovInput {
  partialPath: string;
  width: number;
  height: number;
  rate: CaptionLayerFrameRate;
  plan: CaptionLayerPlan;
}

export async function assembleCaptionLayerMov(
  { partialPath, width, height, rate, plan, pngDir }: CaptionLayerMovInput & { pngDir: string },
  operation: CaptionLayerOperation,
) {
  if (plan.frameCount > 0xffffffff) throw new Error('The caption layer has too many frames for a QuickTime track.');
  const { signal } = operation;
  const sizes: bigint[] = [];
  for (let slot = 0; slot < plan.uniquePaints.length; slot += 1) {
    signal.throwIfAborted();
    sizes.push((await fs.stat(captionLayerPngPath(pngDir, slot), { bigint: true })).size);
  }
  const estimated = plan.runs.reduce((sum, run) => sum + BigInt(run.count) * sizes[run.slotIndex],
    BigInt(plan.frameCount) * 16n + 65536n);
  const minimumReserve = 256n * 1024n * 1024n;
  const proportionalReserve = (estimated + 9n) / 10n;
  const reserve = minimumReserve > proportionalReserve ? minimumReserve : proportionalReserve;
  if (await diskFreeBytes(config.exportDir) < estimated + reserve) {
    throw new Error('Not enough free disk space to assemble the transparent caption layer.');
  }

  const packetHashes: string[] = [];
  async function* packets() {
    let frames = 0;
    let progress = 88;
    for (const { slotIndex, count } of plan.runs) {
      const png = await fs.readFile(captionLayerPngPath(pngDir, slotIndex), { signal });
      if (BigInt(png.length) !== sizes[slotIndex]) throw new Error('A rendered caption PNG changed during assembly.');
      packetHashes[slotIndex] ??= createHash('md5').update(png).digest('hex');
      for (let i = 0; i < count; i += 1) {
        signal.throwIfAborted();
        yield png;
        frames += 1;
        const next = 88 + Math.floor(7 * frames / plan.frameCount);
        if (next > progress) {
          progress = next;
          await reportCaptionLayerProgress(operation, progress, 'Assembling the caption layer…');
        }
      }
    }
  }
  await reportCaptionLayerProgress(operation, 88, 'Assembling the caption layer…');
  const { timescale } = captionLayerTimescale(rate);
  const process = startCaptionLayerProcess(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'png_pipe', '-framerate', `${rate.num}/${rate.den}`, '-i', 'pipe:0',
    '-map', '0:v:0', '-c:v', 'copy', '-an', '-video_track_timescale', String(timescale), '-f', 'mov', partialPath,
  ], signal, 'Caption layer assembly', true);
  process.stdout.resume();
  try {
    await pipeline(packets(), process.stdin, { signal });
    await process.done;
    signal.throwIfAborted();
    await patchMovPngDepth24To32(partialPath, width, height);
    return packetHashes;
  } catch (error) {
    process.stop();
    await process.done.catch(() => {});
    await fs.rm(partialPath, { force: true }).catch(() => {});
    signal.throwIfAborted();
    if (error instanceof Error && !('code' in error)) throw error;
    throw new Error('Could not write the transparent caption layer.');
  }
}

async function capture(command: string, args: string[], signal: AbortSignal, label: string) {
  const process = startCaptionLayerProcess(command, args, signal, label);
  let output = '';
  try {
    for await (const chunk of process.stdout) {
      output += String(chunk);
      if (output.length > 65_536) throw invalidMov('the metadata probe exceeded its output limit');
    }
    await process.done;
    return output;
  } finally {
    process.stop();
    await process.done.catch(() => {});
  }
}

export async function probeCaptionLayerJson(args: string[], signal: AbortSignal, label: string): Promise<unknown> {
  const output = await capture(config.ffprobePath, ['-v', 'error', ...args], signal, label);
  try { return JSON.parse(output); }
  catch { throw new Error(`${label} returned invalid metadata.`); }
}

interface MovProbeStream {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  time_base?: string;
  nb_frames?: string;
}

async function verifyPacketHashes(
  partialPath: string, plan: CaptionLayerPlan, packetHashes: readonly string[], signal: AbortSignal,
) {
  const process = startCaptionLayerProcess(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', partialPath,
    '-map', '0:v:0', '-c:v', 'copy', '-f', 'framemd5', '-',
  ], signal, 'Caption layer packet verification');
  const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
  let runIndex = 0;
  let inRun = 0;
  let frame = 0;
  try {
    for await (const line of lines) {
      if (line.startsWith('#') || !line.trim()) continue;
      const run = plan.runs[runIndex];
      const digest = /,\s*([0-9a-f]{32})\s*$/.exec(line)?.[1];
      if (!run || !digest || digest !== packetHashes[run.slotIndex]) {
        throw invalidMov(`PNG packet ${frame + 1} differs from the render plan`);
      }
      frame += 1;
      inRun += 1;
      if (inRun === run.count) {
        runIndex += 1;
        inRun = 0;
      }
    }
    await process.done;
    if (frame !== plan.frameCount || runIndex !== plan.runs.length) throw invalidMov('the packet count differs from the render plan');
  } finally {
    lines.close();
    process.stop();
    await process.done.catch(() => {});
  }
}

export async function verifyCaptionLayerMov(
  { partialPath, width, height, rate, plan, packetHashes }: CaptionLayerMovInput & { packetHashes: readonly string[] },
  { signal }: CaptionLayerOperation,
) {
  const { frameCount } = plan;
  const { timescale, sampleDelta } = captionLayerTimescale(rate);
  const probe = await probeCaptionLayerJson([
    '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,r_frame_rate,time_base,nb_frames', '-of', 'json', partialPath,
  ], signal, 'Caption layer metadata probe') as { streams?: MovProbeStream[] };
  const video = probe.streams?.[0];
  if (probe.streams?.length !== 1 || video?.codec_type !== 'video' || video.codec_name !== 'png' || video.pix_fmt !== 'rgba'
    || video.width !== width || video.height !== height || video.r_frame_rate !== `${rate.num}/${rate.den}`
    || video.time_base !== `1/${timescale}` || Number(video.nb_frames) !== frameCount) {
    throw invalidMov('the codec, canvas, frame rate, frame count, or stream layout is unexpected');
  }
  const file = await fs.open(partialPath, 'r');
  try {
    const table = await sampleTable(file);
    if ((await pngDepth(file, table, width, height)).depth !== 32) throw invalidMov('the PNG sample depth is not 32');
    const timing = await requireBox(file, table, 'stts');
    if (timing.end - timing.data !== 16) throw invalidMov('expected a single constant-rate timing entry');
    const bytes = await readBytes(file, timing.data, 16, timing.end);
    if (bytes.readUInt32BE(0) !== 0 || bytes.readUInt32BE(4) !== 1 || bytes.readUInt32BE(8) !== frameCount
      || bytes.readUInt32BE(12) !== sampleDelta) {
      throw invalidMov('the constant-rate timing entry differs from the render plan');
    }
  } finally {
    await file.close();
  }
  await verifyPacketHashes(partialPath, plan, packetHashes, signal);
  for (const frame of new Set([0, Math.floor(frameCount / 2), frameCount - 1])) {
    const seekMicros = BigInt(frame) * BigInt(rate.den) * 1_000_000n / BigInt(rate.num);
    const seek = `${seekMicros / 1_000_000n}.${String(seekMicros % 1_000_000n).padStart(6, '0')}`;
    const output = await capture(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror', '-progress', 'pipe:1',
      '-ss', seek, '-err_detect', 'explode', '-i', partialPath, '-map', '0:v:0', '-frames:v', '1', '-f', 'null', '-',
    ], signal, 'Caption layer decode check');
    if (!/^frame=\s*1\s*$/m.test(output)) throw invalidMov(`frame ${frame + 1} did not decode`);
  }
}
