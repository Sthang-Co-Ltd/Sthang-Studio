import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { config } from '../config.js';
import { buildAssCaptionFilter } from './caption-renderer.js';
import { buildCompactCaptionLayerAss, type CaptionLayerPlan } from './caption-layer-plan.js';
import { probeSetparamsAlphaMode } from './preview-filter.js';
import type { CaptionLayerRenderCallbacks } from './caption-layer-types.js';

export interface CaptionLayerOperation {
  signal: AbortSignal;
  onProgress?: CaptionLayerRenderCallbacks['onProgress'];
}

export async function reportCaptionLayerProgress({ signal, onProgress }: CaptionLayerOperation, progress: number, message: string) {
  signal.throwIfAborted();
  await onProgress?.(progress, message);
  signal.throwIfAborted();
}

/** Join each child's close before the caller removes its working files. */
export function startCaptionLayerProcess(
  command: string, args: string[], signal: AbortSignal, label: string, pipeInput = false,
) {
  signal.throwIfAborted();
  const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  let failedToStart = false;
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', () => { failedToStart = true; });
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (failedToStart) reject(new Error(`${label} could not start.`));
      else if (code !== 0) reject(new Error(`${label} failed (exit ${code ?? 'signal'}).`));
      else resolve();
    });
  });
  void done.catch(() => {}); // The caller may still be consuming stdout or feeding stdin.
  child.stdin.on('error', () => {}); // pipeline owns input errors when it supplies frames.
  if (!pipeInput) child.stdin.end();
  return { stdin: child.stdin, stdout: child.stdout, done, stop };
}

export function captionLayerPngPath(pngDir: string, slotIndex: number) {
  return path.join(pngDir, `${String(slotIndex).padStart(6, '0')}.png`);
}

interface CaptionLayerRenderInput {
  plan: CaptionLayerPlan;
  width: number;
  height: number;
  workDir: string;
  fontDirectory: string;
}

export async function renderCaptionLayerPngs(
  { plan, width, height, workDir, fontDirectory }: CaptionLayerRenderInput,
  operation: CaptionLayerOperation,
) {
  const { uniquePaints, header } = plan;
  const count = uniquePaints.length;
  const workers = width * height <= 2_100_000 && os.freemem() >= 3 * 1024 ** 3 && count >= 8 ? 2 : 1;
  const pngDir = path.join(workDir, 'png');
  await fs.mkdir(pngDir, { recursive: true });
  await reportCaptionLayerProgress(operation, 8, 'Rendering transparent captions…');
  const alphaModePrefix = await probeSetparamsAlphaMode() ? 'setparams=alpha_mode=premultiplied,' : '';
  const failure = new AbortController();
  const signal = AbortSignal.any([operation.signal, failure.signal]);
  const rendered = Array<number>(workers).fill(0);
  let progress = 8;
  let pendingProgress = Promise.resolve();

  function updateProgress(worker: number, frame: number) {
    rendered[worker] = frame;
    const next = 8 + Math.floor(80 * rendered.reduce((sum, n) => sum + n, 0) / count);
    if (next <= progress) return pendingProgress;
    progress = next;
    pendingProgress = pendingProgress.then(() => reportCaptionLayerProgress(
      { ...operation, signal }, next, 'Rendering transparent captions…',
    ));
    return pendingProgress;
  }

  async function renderSlice(worker: number) {
    const start = Math.floor(worker * count / workers);
    const length = Math.floor((worker + 1) * count / workers) - start;
    const assPath = path.join(workDir, `paint-${worker}.ass`);
    signal.throwIfAborted();
    await fs.writeFile(assPath, buildCompactCaptionLayerAss(header, uniquePaints, start, length), { signal });
    const ass = buildAssCaptionFilter(assPath, fontDirectory);
    const clock = 'format=rgba,settb=1/1000,setpts=N*1000+500';
    const source = (color: string) => `color=c=${color}:s=${width}x${height}:r=1:d=${length},format=rgba`;
    const filter = [
      `[0:v]${clock},${ass},split[ink][subtract]`,
      `[1:v]${clock},${ass}[white]`,
      '[white][subtract]blend=all_mode=subtract,format=gbrp,extractplanes=r,lut=y=255-val[alpha]',
      `[ink][alpha]alphamerge,${alphaModePrefix}unpremultiply=inplace=1,format=rgba[png]`,
    ].join(';');
    const process = startCaptionLayerProcess(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-progress', 'pipe:1',
      '-f', 'lavfi', '-i', source('black'),
      '-f', 'lavfi', '-i', source('white'),
      '-filter_complex', filter, '-map', '[png]', '-fps_mode', 'passthrough',
      '-c:v', 'png', '-pred', 'none', '-compression_level', '6', '-threads:v', '4',
      '-start_number', String(start), '-f', 'image2', path.join(pngDir, '%06d.png'),
    ], signal, 'Transparent caption rendering');
    const output = createInterface({ input: process.stdout, crlfDelay: Infinity });
    try {
      for await (const line of output) {
        const frame = /^frame=\s*(\d+)$/.exec(line);
        if (frame) await updateProgress(worker, Math.min(length, Number(frame[1])));
      }
      await process.done;
      if (rendered[worker] !== length) throw new Error('Transparent caption rendering produced the wrong number of PNG frames.');
    } finally {
      output.close();
      process.stop();
      await process.done.catch(() => {});
    }
  }

  const results = await Promise.allSettled(Array.from({ length: workers }, (_, worker) =>
    renderSlice(worker).catch((error) => { failure.abort(error); throw error; }),
  ));
  signal.throwIfAborted();
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return pngDir;
}
