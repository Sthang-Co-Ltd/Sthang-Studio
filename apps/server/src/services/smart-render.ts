import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { config } from '../config.js';
import { projectCacheDir } from './cache.js';
import { hashExportFile } from './export-publication.js';
import { atomicJobWrite } from './job-persistence.js';
import { runCommand } from './media.js';
import { makeTempDirectory } from './temp-directory.js';

export const SMART_RENDER_SCHEMA_VERSION = 1;
export const SMART_RENDER_GRID_SECONDS = 4;
export const SMART_RENDER_MIN_DURATION_MS = 12_000;
export const SMART_RENDER_MAX_DURATION_MS = 3 * 3600 * 1000;
export const SMART_RENDER_MAX_DIRTY_RATIO = 0.65;
export const SMART_RENDER_ALLOWED_ENCODERS: ReadonlySet<string> = new Set(['libx264', 'h264_nvenc', 'hevc_nvenc']);
export const SMART_RENDER_MAX_MANIFESTS_PER_PROJECT = 3;

type Codec = 'h264' | 'hevc';
type DecodeMode = 'cpu' | 'nvdec';
type ShouldCancel = () => boolean;

function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function shouldEmitSmartRenderGrid(platform: NodeJS.Platform, encoder: string, durationMs: number) {
  return platform === 'win32' && SMART_RENDER_ALLOWED_ENCODERS.has(encoder)
    && durationMs >= SMART_RENDER_MIN_DURATION_MS && durationMs <= SMART_RENDER_MAX_DURATION_MS;
}

function gridTimes(durationSec: number) {
  return Array.from({ length: Math.ceil(durationSec / SMART_RENDER_GRID_SECONDS) }, (_, i) => i * SMART_RENDER_GRID_SECONDS);
}

export function buildSmartRenderGridArgs(durationMs: number) {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > SMART_RENDER_MAX_DURATION_MS) {
    throw new RangeError('Invalid smart-render grid duration.');
  }
  return ['-force_key_frames', gridTimes(durationMs / 1000).join(','), '-forced-idr', '1'];
}

export interface SmartRenderIdentityInput {
  ffmpegPath: string;
  ffmpegVersion: string;
  sourceMedia: { filename: string; size: number; originalName: string };
  renderArgs: {
    width: number;
    height: number;
    /** Use stable placeholders for the job-local ASS and font directory paths. */
    videoFilters: readonly string[];
    fontDirectorySha256: string;
    encoderArgs: readonly string[];
    colorArgs: readonly string[];
    audioArgs: readonly string[];
    fpsMode: string;
    metadataArgs: readonly string[];
  };
  decodeMode: DecodeMode;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const fields = Object.entries(value).filter(([, field]) => field !== undefined);
    fields.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${fields.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function computeSmartRenderIdentity(input: SmartRenderIdentityInput) {
  return sha256(canonicalJson({
    ...input,
    ffmpegVersion: input.ffmpegVersion.split(/\r?\n/, 1)[0],
    schemaVersion: SMART_RENDER_SCHEMA_VERSION,
    gridSeconds: SMART_RENDER_GRID_SECONDS,
  }));
}

export async function readSmartRenderFfmpegVersion() {
  const { stdout } = await runCommand(config.ffmpegPath, ['-version'], 'Smart-render FFmpeg version', 10_000);
  return stdout.split(/\r?\n/, 1)[0];
}

export async function hashSmartRenderFontDirectory(directory: string) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('Unsupported smart-render font directory.');
    return [entry.name, sha256(await fs.readFile(path.join(directory, entry.name)))];
  }));
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256(canonicalJson(files));
}

function assTime(value: string) {
  const match = /^(\d+):([0-5]\d):([0-5]\d)\.(\d\d)$/.exec(value.trim());
  if (!match) throw new Error('Invalid smart-render ASS timing.');
  return (Number(match[1]) * 360_000 + Number(match[2]) * 6000 + Number(match[3]) * 100 + Number(match[4])) / 100;
}

export function parseAssDialogueLines(assDocument: string) {
  const header: string[] = [];
  const dialogueLines: Array<{ line: string; startSec: number; endSec: number }> = [];
  for (const line of assDocument.split(/\r\n|\n|\r/)) {
    if (/^\s*Comment:/i.test(line)) continue;
    if (!/^\s*Dialogue:/i.test(line)) {
      header.push(line);
      continue;
    }
    const [, start, end] = line.split(',', 4);
    if (!start || !end) throw new Error('Invalid smart-render ASS dialogue.');
    const startSec = assTime(start);
    const endSec = assTime(end);
    if (endSec < startSec) throw new Error('Invalid smart-render ASS dialogue interval.');
    dialogueLines.push({ line, startSec, endSec });
  }
  return { header: header.join('\n'), dialogueLines };
}

function lowerBound<T>(values: readonly T[], matches: (value: T) => boolean) {
  let first = 0;
  let end = values.length;
  while (first < end) {
    const middle = first + Math.floor((end - first) / 2);
    if (matches(values[middle])) end = middle;
    else first = middle + 1;
  }
  return first;
}

export function computeSegmentSignatures(assDocument: string, segmentBoundariesSec: readonly number[]) {
  const { header, dialogueLines } = parseAssDialogueLines(assDocument);
  const overlaps = segmentBoundariesSec.map((): string[] => []);
  for (const { line, startSec, endSec } of dialogueLines) {
    const first = Math.max(0, lowerBound(segmentBoundariesSec, (time) => startSec < time + 0.05) - 1);
    for (let i = first; i < overlaps.length && endSec > segmentBoundariesSec[i] - 0.05; i += 1) {
      overlaps[i].push(line);
    }
  }
  return overlaps.map((lines) => sha256(`${header}\0${lines.join('\n')}`));
}

export interface DirtySegmentRun { startSegIdx: number; endSegIdx: number }

export function planDirtySegmentRuns(
  oldSegments: ReadonlyArray<{ startPts: number; sig: string; frameIndex?: number }>,
  newSignatures: readonly string[],
  frameCount?: number,
) {
  if (oldSegments.length !== newSignatures.length) throw new Error('Smart-render segment count changed.');
  const dirtyRuns: DirtySegmentRun[] = [];
  let dirtyCount = 0;
  const countFrames = frameCount !== undefined && frameCount > 0 && oldSegments.every((segment) => segment.frameIndex !== undefined);
  for (const [index, segment] of oldSegments.entries()) {
    if (segment.sig === newSignatures[index]) continue;
    const previous = dirtyRuns.at(-1);
    if (previous?.endSegIdx === index) previous.endSegIdx += 1;
    else dirtyRuns.push({ startSegIdx: index, endSegIdx: index + 1 });
    dirtyCount += countFrames ? (oldSegments[index + 1]?.frameIndex ?? frameCount) - segment.frameIndex! : 1;
  }
  return { dirtyRuns, dirtyRatio: dirtyCount / (countFrames ? frameCount : oldSegments.length || 1) };
}

/** Decode either a plain hex string or the hex column of ffprobe's -show_data dump. */
function extradataBytes(extradataHex: string | undefined) {
  if (!extradataHex) return Buffer.alloc(0);
  const hex = extradataHex.trim();
  if (/^(?:[\da-f]{2})+$/i.test(hex)) return Buffer.from(hex, 'hex');
  const groups = hex.split(/\r?\n/).map((line) => /^\s*[\da-f]+:\s+([\da-f ]+?)(?:\s{2,}|$)/i.exec(line)?.[1]);
  if (groups.some((group) => !group)) return Buffer.alloc(0);
  return Buffer.from(groups.join('').replaceAll(' ', ''), 'hex');
}

function nalLengthSizeFromBytes(codec: Codec, extradata: Buffer) {
  const index = codec === 'h264' ? 4 : 21;
  return extradata[0] === 1 && extradata.length > index ? (extradata[index] & 3) + 1 : 4;
}

export function parseNalLengthSize(codec: Codec, extradataHex: string | undefined) {
  return nalLengthSizeFromBytes(codec, extradataBytes(extradataHex));
}

function hasIdrNal(codec: Codec, packet: Buffer, nalLengthSize: number) {
  if (!Number.isInteger(nalLengthSize) || nalLengthSize < 1 || nalLengthSize > 4) return false;
  let idr = false;
  let offset = 0;
  while (offset + nalLengthSize <= packet.length) {
    const length = packet.readUIntBE(offset, nalLengthSize);
    offset += nalLengthSize;
    if (length < (codec === 'h264' ? 1 : 2) || length > packet.length - offset) return false;
    const header = packet[offset];
    const type = codec === 'h264' ? header & 0x1f : (header >> 1) & 0x3f;
    if (codec === 'h264' ? type === 5 : type === 19 || type === 20) idr = true;
    offset += length;
  }
  return idr && offset === packet.length;
}

export function isPacketIdrNal(codec: Codec, extradata: Buffer, packet: Buffer) {
  return hasIdrNal(codec, packet, nalLengthSizeFromBytes(codec, extradata));
}

async function readPacketIdr(file: FileHandle, pos: number, size: number, codec: Codec, nalLengthSize: number) {
  if (!Number.isSafeInteger(pos) || pos < 0 || !Number.isSafeInteger(size) || size < 1 || size > 64 * 1024 * 1024) return false;
  const packet = Buffer.allocUnsafe(size);
  const { bytesRead } = await file.read(packet, 0, size, pos);
  return bytesRead === size && hasIdrNal(codec, packet, nalLengthSize);
}

export async function inspectPacketIdrAt(filePath: string, pos: number, size: number, codec: Codec, nalLengthSize: number) {
  const handle = await fs.open(filePath, 'r');
  try {
    return await readPacketIdr(handle, pos, size, codec, nalLengthSize);
  } finally {
    await handle.close();
  }
}

interface TimeBase { num: number; den: number }

function ticksToUs(pts: number, num: number, den: number, rounding: 'nearest' | 'floor') {
  const numerator = BigInt(pts) * BigInt(num) * 1_000_000n;
  const denominator = BigInt(den);
  if (denominator <= 0n) throw new RangeError('Invalid smart-render timescale.');
  if (rounding === 'floor') return numerator / denominator - (numerator % denominator < 0n ? 1n : 0n);
  if (numerator < 0n) return -((-numerator + denominator / 2n) / denominator);
  return (numerator + denominator / 2n) / denominator;
}

export function ptsToUs(pts: number, num: number, den: number) {
  const microseconds = Number(ticksToUs(pts, num, den, 'nearest'));
  if (!Number.isSafeInteger(microseconds)) throw new RangeError('Smart-render timestamp is out of range.');
  return microseconds;
}

export type SmartConcatRange = {
  filePath: string;
  startPts: number;
} & ({ kind: 'rendered'; runFirstPts: number; endPts?: number }
  | { kind: 'unchanged'; endPts?: number; previousDts?: number; nextDts?: number });

export function buildSmartConcatList(ranges: readonly SmartConcatRange[], timeBase: TimeBase) {
  const toUs = (pts: number) => ptsToUs(pts, timeBase.num, timeBase.den);
  const lines = ['ffconcat version 1.0'];
  for (const [index, range] of ranges.entries()) {
    if (/[\r\n\0]/.test(range.filePath)) throw new Error('Invalid smart-render concat path.');
    const quoted = range.filePath.replaceAll('\\', '/').replaceAll("'", "'\\''");
    lines.push(`file '${quoted}'`, `inpoint ${toUs(range.kind === 'rendered' ? range.runFirstPts : range.startPts)}us`);
    if (index === ranges.length - 1) continue;
    if (range.endPts === undefined || range.endPts <= range.startPts) throw new Error('Invalid smart-render concat range.');
    if (range.kind === 'unchanged') {
      if (range.previousDts === undefined || range.nextDts === undefined) throw new Error('Missing smart-render outpoint.');
      const outpoint = Math.floor((toUs(range.previousDts) + toUs(range.nextDts)) / 2);
      if (outpoint <= toUs(range.previousDts)) throw new Error('Smart-render outpoint is not representable.');
      lines.push(`outpoint ${outpoint}us`);
    }
    lines.push(`duration ${toUs(range.endPts) - toUs(range.startPts)}us`);
  }
  return `${lines.join('\n')}\n`;
}

interface SmartRenderSegment { startPts: number; frameIndex: number; sig: string }

interface SmartVideo {
  timescale: number;
  extradataSha256: string;
  codec: Codec;
  profile: string;
  level: number;
  width: number;
  height: number;
  pixFmt: string;
  sar: string;
  colorPrimaries: string | null;
  colorTransfer: string | null;
  colorSpace: string | null;
  colorRange: string | null;
  codecTag: string;
  frameCount: number;
  ptsListSha256: string;
  startTime: number;
  duration: number;
}

interface SmartAudio { streamCount: number; packetCounts: number[]; durations: number[] }

export interface SmartRenderManifest {
  schemaVersion: typeof SMART_RENDER_SCHEMA_VERSION;
  identityHash: string;
  createdAt: string;
  export: { filename: string; sizeBytes: number; mtimeMs: number; sha256: string };
  video: SmartVideo;
  audio: SmartAudio;
  sourceFrameCount: number;
  gridSeconds: typeof SMART_RENDER_GRID_SECONDS;
  segments: SmartRenderSegment[];
}

interface Packet { pts: number; dts: number; size: number; pos: number; flags: string }
interface Stream {
  index: number;
  codec_type: string;
  codec_name?: string;
  time_base?: string;
  nb_frames?: string;
  start_time?: string;
  duration?: string;
  field_order?: string;
  sample_aspect_ratio?: string;
  extradata?: string;
  profile?: string;
  level?: number;
  width?: number;
  height?: number;
  pix_fmt?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
  codec_tag_string?: string;
  disposition?: { attached_pic?: number };
}

interface ProbedMedia {
  stream: Stream;
  format: { format_name?: string; start_time?: string; duration?: string };
  timeBase: TimeBase;
  packets: Packet[];
  presented: Packet[];
  audio: SmartAudio;
}

class SmartRenderFailure extends Error {}

function requireSmart(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new SmartRenderFailure(reason);
}

class SmartRenderCancelled extends Error {
  constructor() { super('Video export cancelled.'); }
}

function checkCancellation(shouldCancel?: ShouldCancel) {
  if (shouldCancel?.()) throw new SmartRenderCancelled();
}

function propagateCancellation(error: unknown, shouldCancel?: ShouldCancel) {
  if (error instanceof Error && error.message === 'Video export cancelled.') throw error;
  checkCancellation(shouldCancel);
}

/** Stream packet records so long exports do not buffer ffprobe's raw output. */
async function runSmartCommand(
  command: string, args: string[], reason: string, shouldCancel?: ShouldCancel, onLine?: (line: string) => void, timeoutMs = 0,
) {
  checkCancellation(shouldCancel);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', onLine ? 'pipe' : 'ignore', 'ignore'] });
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      child.kill();
    };
    const cancelTimer = shouldCancel && setInterval(() => {
      if (shouldCancel()) stop(new SmartRenderCancelled());
    }, 200);
    const timeout = timeoutMs > 0 && setTimeout(() => stop(new SmartRenderFailure(reason)), timeoutMs);
    if (child.stdout && onLine) {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on('line', (line) => {
        if (failure) return;
        try { onLine(line); } catch { stop(new SmartRenderFailure(reason)); }
      });
      lines.on('error', () => stop(new SmartRenderFailure(reason)));
    }
    child.once('error', () => { failure ??= new SmartRenderFailure(reason); });
    child.once('close', (code) => {
      if (cancelTimer) clearInterval(cancelTimer);
      if (timeout) clearTimeout(timeout);
      if (shouldCancel?.()) reject(new SmartRenderCancelled());
      else if (failure || code !== 0) reject(failure ?? new SmartRenderFailure(reason));
      else resolve();
    });
  });
}

function int(value: string | undefined) {
  return value && /^-?\d+$/.test(value) ? Number(value) : NaN;
}

function increasing(values: readonly Packet[], field: 'pts' | 'dts') {
  return values.every((packet, i) => i === 0 || packet[field] > values[i - 1][field]);
}

async function probeMedia(filePath: string, shouldCancel?: ShouldCancel, videoOnly = false): Promise<ProbedMedia> {
  const baseArgs = ['-v', 'error', ...(videoOnly ? ['-select_streams', 'v:0'] : [])];
  let json = '';
  await runSmartCommand(config.ffprobePath, [
    ...baseArgs, '-show_streams', '-show_format', '-show_data', '-of', 'json', filePath,
  ], 'media-probe-failed', shouldCancel, (line) => {
    json += line;
    if (json.length > 4 * 1024 * 1024) throw new Error('Oversized stream metadata.');
  }, 30_000);
  const parsed = JSON.parse(json) as { streams: Stream[]; format: ProbedMedia['format'] };
  const stream = parsed.streams.find((item) => item.codec_type === 'video');
  requireSmart(stream, 'missing-video-stream');
  const [num, den] = (stream.time_base ?? '').split('/').map(Number);
  requireSmart(Number.isSafeInteger(num) && Number.isSafeInteger(den) && num > 0 && den > 0, 'invalid-time-base');
  const audioStreams = parsed.streams.filter((item) => item.codec_type === 'audio');
  const audioIndex = new Map(audioStreams.map((item, i) => [item.index, i]));
  const audio: SmartAudio = {
    streamCount: audioStreams.length,
    packetCounts: audioStreams.map(() => 0),
    durations: audioStreams.map((item) => Number(item.duration ?? NaN)),
  };
  const packets: Packet[] = [];
  await runSmartCommand(config.ffprobePath, [
    ...baseArgs, '-show_packets', '-show_entries', 'packet=stream_index,pts,dts,size,pos,flags:packet_side_data=',
    '-of', 'compact=p=0', filePath,
  ], 'packet-probe-failed', shouldCancel, (line) => {
    if (!line.startsWith('stream_index=')) return;
    const fields = Object.fromEntries(line.split('|').map((pair) => pair.split('=', 2)));
    const index = int(fields.stream_index);
    if (index === stream.index) {
      const packet = { pts: int(fields.pts), dts: int(fields.dts), size: int(fields.size), pos: int(fields.pos), flags: fields.flags };
      if (![packet.pts, packet.dts, packet.size, packet.pos].every(Number.isSafeInteger) || !packet.flags || packet.size <= 0 || packet.pos < 0) {
        throw new Error('Invalid packet fields.');
      }
      packets.push(packet);
    } else {
      const ordinal = audioIndex.get(index);
      if (ordinal !== undefined) audio.packetCounts[ordinal] += 1;
    }
  });
  requireSmart(packets.length > 0, 'missing-video-packets');
  return { stream, format: parsed.format, timeBase: { num, den }, packets, presented: packets.slice().sort((a, b) => a.pts - b.pts), audio };
}

function isCodec(value: string | undefined): value is Codec {
  return value === 'h264' || value === 'hevc';
}

function videoContract(media: ProbedMedia): SmartVideo {
  const { stream, timeBase, presented } = media;
  const extradata = extradataBytes(stream.extradata);
  requireSmart(timeBase.num === 1 && isCodec(stream.codec_name) && extradata.length > 0 && stream.profile
    && Number.isInteger(stream.level) && stream.width && stream.height && stream.pix_fmt && stream.sample_aspect_ratio
    && stream.codec_tag_string && Number.isFinite(Number(stream.start_time)) && Number(stream.duration) > 0
    && Number(stream.nb_frames) === presented.length, 'unsupported-export-stream');
  return {
    timescale: timeBase.den,
    extradataSha256: sha256(extradata),
    codec: stream.codec_name,
    profile: stream.profile,
    level: stream.level!,
    width: stream.width,
    height: stream.height,
    pixFmt: stream.pix_fmt,
    sar: stream.sample_aspect_ratio,
    colorPrimaries: stream.color_primaries ?? null,
    colorTransfer: stream.color_transfer ?? null,
    colorSpace: stream.color_space ?? null,
    colorRange: stream.color_range ?? null,
    codecTag: stream.codec_tag_string,
    frameCount: presented.length,
    ptsListSha256: sha256(presented.map((packet) => packet.pts).join(',')),
    startTime: Number(stream.start_time),
    duration: Number(stream.duration),
  };
}

const isKey = (packet: Packet) => packet.flags.includes('K');

async function checkIdrs(filePath: string, packets: readonly Packet[], media: ProbedMedia, shouldCancel?: ShouldCancel) {
  const codec = media.stream.codec_name;
  requireSmart(isCodec(codec), 'unsupported-export-stream');
  const lengthSize = parseNalLengthSize(codec, media.stream.extradata);
  const file = await fs.open(filePath, 'r');
  try {
    for (const packet of packets) {
      checkCancellation(shouldCancel);
      requireSmart(packet && isKey(packet) && await readPacketIdr(file, packet.pos, packet.size, codec, lengthSize), 'segment-not-idr');
    }
  } finally {
    await file.close();
  }
}

function projectManifestDir(projectId: string) {
  return path.join(projectCacheDir(projectId), 'smart-render');
}

function isExportFilename(filename: unknown): filename is string {
  return typeof filename === 'string' && !/[\\/:\r\n\0]/.test(filename) && /\.mp4$/i.test(filename);
}

function sameFile(before: Stats, after: Stats) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs;
}

const manifestNamePattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.json$/i;
const hashPattern = /^[\da-f]{64}$/;

async function listManifests(directory: string) {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const records = await Promise.all(entries.filter((entry) => entry.isFile() && manifestNamePattern.test(entry.name)).map(async (entry) => {
    const file = path.join(directory, entry.name);
    const manifest = await fs.readFile(file, 'utf8')
      .then((value) => JSON.parse(value) as SmartRenderManifest | null).catch(() => null);
    const createdAt = Date.parse(manifest?.createdAt ?? '');
    return { file, manifest, createdAt: Number.isFinite(createdAt) ? createdAt : 0 };
  }));
  return records.sort((a, b) => b.createdAt - a.createdAt);
}

const manifestWrites = new Map<string, Promise<void>>();

async function writeManifest(projectId: string, manifest: SmartRenderManifest) {
  const directory = projectManifestDir(projectId);
  const task = (manifestWrites.get(directory) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await atomicJobWrite(path.join(directory, `${randomUUID()}.json`), JSON.stringify(manifest));
    const records = await listManifests(directory);
    await Promise.all(records.slice(SMART_RENDER_MAX_MANIFESTS_PER_PROJECT).map(({ file }) => fs.rm(file, { force: true }).catch(() => {})));
  });
  manifestWrites.set(directory, task);
  try {
    await task;
  } finally {
    if (manifestWrites.get(directory) === task) manifestWrites.delete(directory);
  }
}

interface FrameSource {
  container: string;
  codec: string | undefined;
  sampleAspectRatio: number;
  fieldOrder: string | undefined;
  firstPts: number;
  sourceFrameCount: number;
  uniquePts: boolean;
}

function sourceDetails(media: ProbedMedia): FrameSource {
  const [sarNum, sarDen] = (media.stream.sample_aspect_ratio ?? '').split(':').map(Number);
  return {
    container: media.format.format_name ?? '',
    codec: media.stream.disposition?.attached_pic ? undefined : media.stream.codec_name,
    sampleAspectRatio: sarNum / sarDen,
    fieldOrder: media.stream.field_order,
    firstPts: media.presented[0].pts,
    sourceFrameCount: media.presented.length,
    uniquePts: increasing(media.presented, 'pts') && Number(media.stream.nb_frames) === media.presented.length,
  };
}

function sourceIneligibility(source: FrameSource) {
  if (!source.container.split(',').some((name) => name === 'mov' || name === 'mp4')) return 'unsupported-source-container';
  if (!isCodec(source.codec)) return 'unsupported-source-codec';
  if (source.sampleAspectRatio !== 1) return 'non-square-source-sar';
  if (source.fieldOrder && ['tt', 'bb', 'tb', 'bt'].includes(source.fieldOrder)) return 'interlaced-source';
  if (source.firstPts !== 0) return 'nonzero-source-start';
  if (!source.uniquePts) return 'source-frame-collision';
  return undefined;
}

export interface RecordSmartRenderManifestInput {
  projectId: string;
  identityHash: string;
  sourcePath: string;
  exportFilename: string;
  assDocument: string;
  /** Existing publication hash, when available. The caller records after rename. */
  sha256?: string;
  shouldCancel?: ShouldCancel;
}

/** Call after publishing an export that used the cold grid or verified splicing. */
export async function recordSmartRenderManifest(input: RecordSmartRenderManifestInput): Promise<SmartRenderManifest | null> {
  const { projectId, identityHash, sourcePath, exportFilename, assDocument, shouldCancel } = input;
  try {
    if (!isExportFilename(exportFilename) || !hashPattern.test(identityHash)) return null;
    const exportPath = path.join(config.exportDir, exportFilename);
    const stat = await fs.lstat(exportPath);
    if (!stat.isFile()) return null;
    const [source, prior] = await Promise.all([probeMedia(sourcePath, shouldCancel, true), probeMedia(exportPath, shouldCancel)]);
    const sourceInfo = sourceDetails(source);
    const video = videoContract(prior);
    const duration = Number(prior.format.duration);
    const durationMs = duration * 1000;
    if (sourceIneligibility(sourceInfo) || sourceInfo.sourceFrameCount !== video.frameCount
      || durationMs < SMART_RENDER_MIN_DURATION_MS || durationMs > SMART_RENDER_MAX_DURATION_MS
      || !Number.isFinite(durationMs) || !increasing(prior.presented, 'pts') || !increasing(prior.packets, 'dts')
      || prior.presented[0].pts !== 0 || video.startTime !== 0 || !prior.audio.durations.every(Number.isFinite)) return null;

    // A grid target can round onto the encoder's frame clock. Record the actual
    // IDR PTS in presentation order and require a distinct point for each target.
    const keys = prior.presented.filter(isKey);
    const segments = gridTimes(video.duration).filter((target) => target <= prior.presented.at(-1)!.pts / video.timescale).map((target) => {
      const at = lowerBound(keys, (packet) => packet.pts >= target * video.timescale);
      const later = keys[at];
      const earlier = keys[at - 1];
      const packet = !later || (earlier && target * video.timescale - earlier.pts < later.pts - target * video.timescale) ? earlier : later;
      requireSmart(packet && Math.abs(packet.pts / video.timescale - target) <= 0.05, 'grid-idr-missing');
      return { startPts: packet.pts, frameIndex: lowerBound(prior.presented, (frame) => frame.pts >= packet.pts) };
    });
    if (!segments.length || segments[0].startPts !== 0 || segments.some((s, i) => i > 0 && s.startPts <= segments[i - 1].startPts)) return null;
    await checkIdrs(exportPath, segments.map((segment) => prior.presented[segment.frameIndex]), prior, shouldCancel);
    const signatures = computeSegmentSignatures(assDocument, segments.map((segment) => segment.startPts / video.timescale));
    const digest = input.sha256 ?? (await hashExportFile(exportPath, shouldCancel)).sha256;
    const after = await fs.lstat(exportPath);
    if (!hashPattern.test(digest) || !sameFile(stat, after)) return null;
    checkCancellation(shouldCancel);
    const manifest: SmartRenderManifest = {
      schemaVersion: SMART_RENDER_SCHEMA_VERSION,
      identityHash,
      createdAt: new Date().toISOString(),
      export: { filename: exportFilename, sizeBytes: stat.size, mtimeMs: stat.mtimeMs, sha256: digest },
      video,
      audio: prior.audio,
      sourceFrameCount: sourceInfo.sourceFrameCount,
      gridSeconds: SMART_RENDER_GRID_SECONDS,
      segments: segments.map((segment, i) => ({ ...segment, sig: signatures[i] })),
    };
    await writeManifest(projectId, manifest);
    return manifest;
  } catch {
    // The already published export is usable without this optional cache.
    return null;
  }
}

export type MatchingSmartRenderManifest = { manifest: SmartRenderManifest; exportPath: string; stat: Stats }
  | { manifest: null; reason: string };

export async function findMatchingSmartRenderManifest(
  projectId: string, identityHash: string, shouldCancel?: ShouldCancel,
): Promise<MatchingSmartRenderManifest> {
  const records = await listManifests(projectManifestDir(projectId));
  let reason = 'manifest-missing';
  for (const { manifest } of records) {
    checkCancellation(shouldCancel);
    if (manifest?.schemaVersion !== SMART_RENDER_SCHEMA_VERSION || manifest.identityHash !== identityHash
      || manifest.gridSeconds !== SMART_RENDER_GRID_SECONDS || !isExportFilename(manifest.export?.filename)
      || !hashPattern.test(manifest.export.sha256)) continue;
    const exportPath = path.join(config.exportDir, manifest.export.filename);
    try {
      const stat = await fs.lstat(exportPath);
      if (!stat.isFile() || stat.size !== manifest.export.sizeBytes || stat.mtimeMs !== manifest.export.mtimeMs) {
        reason = 'prior-export-stat-mismatch';
        continue;
      }
      const hashed = await hashExportFile(exportPath, shouldCancel);
      if (hashed.sha256 !== manifest.export.sha256) {
        reason = 'prior-export-sha-mismatch';
        continue;
      }
      if (hashed.sizeBytes === stat.size && sameFile(stat, await fs.lstat(exportPath))) return { manifest, exportPath, stat };
      reason = 'prior-export-stat-mismatch';
    } catch (error) {
      propagateCancellation(error, shouldCancel);
      reason = 'prior-export-unavailable';
    }
  }
  return { manifest: null, reason };
}

interface BaseEligibility {
  platform: NodeJS.Platform;
  encoder: string;
  durationMs: number;
  settings: { frameRate: string | number };
}

function baseIneligibility(input: BaseEligibility) {
  if (input.platform !== 'win32') return 'unsupported-platform';
  if (!SMART_RENDER_ALLOWED_ENCODERS.has(input.encoder)) return 'unsupported-encoder';
  if (!shouldEmitSmartRenderGrid(input.platform, input.encoder, input.durationMs)) return 'unsupported-duration';
  if (input.settings.frameRate !== 'source') return 'fixed-output-frame-rate';
  return undefined;
}

type EligibilityInput = BaseEligibility & {
  source: FrameSource;
  prior: null | { firstPts: number; sourceFrameCount: number; shaMatches: boolean };
  dirtyFrameRatio: number;
  dirtyRuns: readonly DirtySegmentRun[];
};

export function evaluateSmartRenderEligibility(input: EligibilityInput):
  { eligible: true; dirtyRuns: readonly DirtySegmentRun[]; dirtyFrameRatio: number } | { eligible: false; reason: string } {
  const reason = baseIneligibility(input) ?? sourceIneligibility(input.source);
  if (reason) return { eligible: false, reason };
  if (!input.prior) return { eligible: false, reason: 'manifest-missing' };
  if (!input.prior.shaMatches) return { eligible: false, reason: 'prior-export-sha-mismatch' };
  if (input.prior.firstPts !== 0) return { eligible: false, reason: 'nonzero-prior-start' };
  if (input.source.sourceFrameCount !== input.prior.sourceFrameCount) return { eligible: false, reason: 'source-frame-count-mismatch' };
  if (!input.dirtyRuns.length) return { eligible: false, reason: 'no-dirty-segments' };
  if (!(input.dirtyFrameRatio > 0 && input.dirtyFrameRatio <= SMART_RENDER_MAX_DIRTY_RATIO)) {
    return { eligible: false, reason: 'dirty-frame-ratio-exceeded' };
  }
  return { eligible: true, dirtyRuns: input.dirtyRuns, dirtyFrameRatio: input.dirtyFrameRatio };
}

export interface SmartReExportInput extends Omit<BaseEligibility, 'platform'> {
  projectId: string;
  identityHash: string;
  sourcePath: string;
  assDocument: string;
  workDir: string;
  partialPath: string;
  coldVfChain: string;
  encoderArgs: readonly string[];
  colorArgs: readonly string[];
  decodeMode: DecodeMode;
  shouldCancel?: ShouldCancel;
}

interface SplicePiece {
  range: SmartConcatRange;
  firstFrame: number;
  endFrame: number;
  /** The dirty run's packets in presentation order. */
  rendered?: Packet[];
}

function checkSegmentBoundaries(manifest: SmartRenderManifest, prior: ProbedMedia) {
  const { segments } = manifest;
  requireSmart(Array.isArray(segments) && segments.length > 0 && segments[0]?.frameIndex === 0, 'invalid-manifest-segments');
  for (const [i, segment] of segments.entries()) {
    const packet = prior.presented[segment.frameIndex];
    requireSmart(packet && packet.pts === segment.startPts && packet === prior.packets[segment.frameIndex]
      && hashPattern.test(segment.sig) && (i === 0 || segment.frameIndex > segments[i - 1].frameIndex), 'invalid-manifest-segments');
  }
}

const ffmpegStart = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];

function floorUsSec(pts: number, { num, den }: TimeBase) {
  const us = ticksToUs(pts, num, den, 'floor');
  return `${us / 1_000_000n}.${String(us % 1_000_000n).padStart(6, '0')}`;
}

async function renderDirtyRun(
  input: SmartReExportInput, manifest: SmartRenderManifest, source: ProbedMedia, prior: ProbedMedia, run: DirtySegmentRun,
): Promise<SplicePiece> {
  const { startSegIdx, endSegIdx } = run;
  const start = manifest.segments[startSegIdx];
  const end = manifest.segments[endSegIdx];
  const firstFrame = start.frameIndex;
  const endFrame = end?.frameIndex ?? prior.presented.length;
  const timescale = manifest.video.timescale;
  const startSec = start.startPts / timescale;
  const endSec = end ? end.startPts / timescale : manifest.video.duration;
  const nextGrid = (Math.floor(startSec / SMART_RENDER_GRID_SECONDS) + 1) * SMART_RENDER_GRID_SECONDS;
  const forcedKeys = [floorUsSec(start.startPts, prior.timeBase)];
  for (let grid = nextGrid; grid < endSec; grid += SMART_RENDER_GRID_SECONDS) forcedKeys.push(String(grid));
  const filePath = path.join(input.workDir, `run-${startSegIdx}-${endSegIdx}.mp4`);
  const startSrcPts = source.presented[firstFrame].pts;
  const endSrcPts = source.presented[endFrame]?.pts ?? source.presented.at(-1)!.pts + 1;
  await runSmartCommand(config.ffmpegPath, [
    ...ffmpegStart,
    ...(input.decodeMode === 'nvdec' ? ['-hwaccel', 'cuda'] : []),
    '-ss', Math.max(0, startSec - 3).toFixed(3), '-copyts', '-i', input.sourcePath,
    '-map', '0:v:0', '-vf', `trim=start_pts=${startSrcPts}:end_pts=${endSrcPts},${input.coldVfChain}`,
    ...input.encoderArgs, '-force_key_frames', forcedKeys.join(','), '-forced-idr', '1', '-an', ...input.colorArgs,
    '-fps_mode', 'vfr', '-video_track_timescale', String(timescale), '-movie_timescale', String(timescale), filePath,
  ], 'dirty-run-encode-failed', input.shouldCancel);
  const media = await probeMedia(filePath, input.shouldCancel, true);
  const video = videoContract(media);
  requireSmart(video.timescale === timescale && media.presented.length === endFrame - firstFrame
    && media.presented.every((p, i) => p.pts === prior.presented[firstFrame + i].pts), 'dirty-run-pts-mismatch');
  requireSmart(video.extradataSha256 === manifest.video.extradataSha256, 'dirty-run-extradata-mismatch');
  requireSmart(media.packets[0] === media.presented[0], 'dirty-run-first-packet-mismatch');
  await checkIdrs(filePath, [media.packets[0]], media, input.shouldCancel);
  return {
    range: { kind: 'rendered', filePath, startPts: start.startPts, runFirstPts: media.packets[0].pts, endPts: end?.startPts },
    firstFrame,
    endFrame,
    rendered: media.presented,
  };
}

function unchangedPiece(manifest: SmartRenderManifest, prior: ProbedMedia, filePath: string, startIdx: number, endIdx: number): SplicePiece {
  const start = manifest.segments[startIdx];
  const end = manifest.segments[endIdx];
  return {
    range: {
      kind: 'unchanged', filePath, startPts: start.startPts, endPts: end?.startPts,
      previousDts: end && prior.packets[end.frameIndex - 1].dts,
      nextDts: end && prior.packets[end.frameIndex].dts,
    },
    firstFrame: start.frameIndex,
    endFrame: end?.frameIndex ?? prior.presented.length,
  };
}

function rateOption(args: readonly string[], name: string) {
  const value = args[args.lastIndexOf(name) + 1];
  if (!args.includes(name) || !value) return NaN;
  const match = /^(\d+(?:\.\d+)?)([kKMGT]?)$/.exec(value);
  if (!match) return NaN;
  const scale = { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  return Number(match[1]) * scale[match[2] as keyof typeof scale];
}

function withinPeakBitrate(packets: readonly Packet[], timescale: number, limit: number) {
  if (!Number.isFinite(limit) || limit <= 0) return false;
  let start = 0;
  let bits = 0;
  for (const packet of packets) {
    while (packet.pts - packets[start].pts >= timescale) {
      bits -= packets[start].size * 8;
      start += 1;
    }
    bits += packet.size * 8;
    if (bits > limit) return false;
  }
  return true;
}

/** Run after a successful concat remux. The caller owns normal export validation and publication. */
export async function verifySmartRenderOutput(
  input: SmartReExportInput, manifest: SmartRenderManifest, prior: ProbedMedia, pieces: readonly SplicePiece[],
) {
  const output = await probeMedia(input.partialPath, input.shouldCancel);
  requireSmart(output.presented.length === prior.presented.length && increasing(output.presented, 'pts')
    && increasing(output.packets, 'dts') && output.presented.every((p, i) => p.pts === prior.presented[i].pts), 'splice-timestamps-mismatch');
  for (const piece of pieces) {
    for (let i = piece.firstFrame; i < piece.endFrame; i += 1) {
      const packet = output.presented[i];
      if (piece.rendered) {
        const expected = piece.rendered[i - piece.firstFrame];
        requireSmart(packet.size === expected.size && isKey(packet) === isKey(expected), 'splice-dirty-packet-mismatch');
      } else {
        const expected = prior.presented[i];
        requireSmart(packet.dts === expected.dts && packet.size === expected.size && packet.flags === expected.flags, 'splice-unchanged-packet-mismatch');
      }
    }
  }
  await checkIdrs(input.partialPath, manifest.segments.map((segment) => output.presented[segment.frameIndex]), output, input.shouldCancel);
  const video = videoContract(output);
  requireSmart(video.startTime === manifest.video.startTime && video.duration === manifest.video.duration
    && output.format.start_time === prior.format.start_time && output.format.duration === prior.format.duration, 'splice-duration-mismatch');
  requireSmart(canonicalJson(video) === canonicalJson(manifest.video), 'splice-video-contract-mismatch');
  requireSmart(canonicalJson(output.audio) === canonicalJson(manifest.audio), 'splice-audio-contract-mismatch');
  for (const { range } of pieces.slice(1)) {
    const seamSec = range.startPts / video.timescale;
    await runSmartCommand(config.ffmpegPath, [
      '-v', 'error', '-xerror', '-nostdin', '-ss', Math.max(0, seamSec - 2).toFixed(3), '-t', '4',
      '-i', input.partialPath, '-f', 'null', '-',
    ], 'splice-seam-decode-failed', input.shouldCancel, undefined, 60_000);
  }
  if (input.encoder === 'h264_nvenc' || input.encoder === 'hevc_nvenc') {
    const limit = rateOption(input.encoderArgs, '-maxrate') + rateOption(input.encoderArgs, '-bufsize');
    requireSmart(withinPeakBitrate(output.presented, video.timescale, limit), 'splice-peak-bitrate-exceeded');
  }
}

export async function trySmartReExport(input: SmartReExportInput): Promise<{ used: true } | { used: false; reason: string }> {
  const eligibility = { ...input, platform: process.platform };
  const baseReason = baseIneligibility(eligibility);
  checkCancellation(input.shouldCancel);
  if (baseReason) return { used: false, reason: baseReason };
  let scratch: string | undefined;
  try {
    const found = await findMatchingSmartRenderManifest(input.projectId, input.identityHash, input.shouldCancel);
    if (!found.manifest) return { used: false, reason: found.reason };
    const { manifest, exportPath } = found;
    const sourceStat = await fs.stat(input.sourcePath);
    const source = await probeMedia(input.sourcePath, input.shouldCancel, true);
    const details = sourceDetails(source);
    const sourceReason = sourceIneligibility(details);
    if (sourceReason) return { used: false, reason: sourceReason };
    if (details.sourceFrameCount !== manifest.sourceFrameCount) return { used: false, reason: 'source-frame-count-mismatch' };

    const prior = await probeMedia(exportPath, input.shouldCancel);
    requireSmart(prior.presented[0].pts === 0, 'nonzero-prior-start');
    requireSmart(increasing(prior.packets, 'dts') && increasing(prior.presented, 'pts')
      && prior.presented.length === details.sourceFrameCount && canonicalJson(videoContract(prior)) === canonicalJson(manifest.video)
      && canonicalJson(prior.audio) === canonicalJson(manifest.audio), 'prior-export-contract-mismatch');
    checkSegmentBoundaries(manifest, prior);
    const boundaries = manifest.segments.map(({ startPts }) => startPts / manifest.video.timescale);
    const nextSignatures = computeSegmentSignatures(input.assDocument, boundaries);
    const { dirtyRuns, dirtyRatio } = planDirtySegmentRuns(manifest.segments, nextSignatures, prior.presented.length);
    const decision = evaluateSmartRenderEligibility({
      ...eligibility,
      source: details,
      prior: { firstPts: prior.presented[0].pts, sourceFrameCount: manifest.sourceFrameCount, shaMatches: true },
      dirtyFrameRatio: dirtyRatio,
      dirtyRuns,
    });
    if (!decision.eligible) return { used: false, reason: decision.reason };

    // Keep optional files separate from ASS/fonts and the publishable partial.
    scratch = await makeTempDirectory(input.workDir, 'smart-splice-');
    const scratchInput = { ...input, workDir: scratch };
    const pieces: SplicePiece[] = [];
    let cursor = 0;
    for (const run of decision.dirtyRuns) {
      if (cursor < run.startSegIdx) pieces.push(unchangedPiece(manifest, prior, exportPath, cursor, run.startSegIdx));
      pieces.push(await renderDirtyRun(scratchInput, manifest, source, prior, run));
      cursor = run.endSegIdx;
    }
    if (cursor < manifest.segments.length) pieces.push(unchangedPiece(manifest, prior, exportPath, cursor, manifest.segments.length));
    const listPath = path.join(scratch, 'smart-render.ffconcat');
    await fs.writeFile(listPath, buildSmartConcatList(pieces.map((piece) => piece.range), prior.timeBase), 'utf8');
    await runSmartCommand(config.ffmpegPath, [
      ...ffmpegStart, '-copyts', '-auto_convert', '0', '-f', 'concat', '-safe', '0', '-i', listPath, '-i', exportPath,
      '-map', '0:v:0', '-map', '1:a?', '-c', 'copy', '-map_metadata', '1', '-metadata:s:v:0', 'rotate=0',
      '-video_track_timescale', String(manifest.video.timescale), '-movflags', '+faststart', input.partialPath,
    ], 'splice-remux-failed', input.shouldCancel);
    await verifySmartRenderOutput(input, manifest, prior, pieces);
    requireSmart(sameFile(found.stat, await fs.lstat(exportPath)), 'prior-export-stat-mismatch');
    requireSmart(sameFile(sourceStat, await fs.stat(input.sourcePath)), 'source-stat-mismatch');
    checkCancellation(input.shouldCancel);
    return { used: true };
  } catch (error) {
    await fs.rm(input.partialPath, { force: true }).catch(() => {});
    propagateCancellation(error, input.shouldCancel);
    return { used: false, reason: error instanceof SmartRenderFailure ? error.message : 'smart-render-failed' };
  } finally {
    if (scratch) await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
