import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { planCaptionRenderStates, type CaptionAppearance, type CaptionPreviewFrame, type CaptionPreviewResult, type CaptionSegment } from '@kcs/shared';
import { validateCaptionOverflow } from './caption-overflow.js';
import { buildAssDocument, captionPreviewPaintAppearance, type CaptionPreviewPaint } from './caption-renderer.js';
import { previewFilter } from './preview-filter.js';
import { parsePreviewBboxes } from './caption-preview-bbox.js';
import type { FontLease } from './preview-font-cache.js';
import { PreviewPngReader } from './preview-png-reader.js';
export { PreviewPngReader } from './preview-png-reader.js';

export const diagnostics = { starts: 0, frames: 0, fallbacks: 0, assWrites: 0, sessionDirectories: 0,
  drains: 0, drainKills: 0, lastDrainMs: 0, maxDrainMs: 0 };
export class PreviewTransportError extends Error {}

type Bounds = CaptionPreviewFrame['bounds'];
export interface PreviewScope { projectId: string; mediaIdentity: string }
export interface FrameInput {
  captions: CaptionSegment[];
  appearance: CaptionAppearance;
  timesMs: number[];
  focusIndices?: number[];
  paint?: CaptionPreviewPaint;
}

/** Fixed-size, complete PPM packets avoid image2pipe waiting for a subsequent request
 * to fill its read buffer. Alternating seed dimensions deliberately reinitializes
 * FFmpeg's graph, reloading the ASS document without restarting the native process.
 * This retains the executable, NOT libass's glyph cache. The output canvas never changes.
 */
export function previewSeedPacket(size: 64 | 65): Buffer {
  const prefix = 'P6\n#';
  const suffix = `\n${size} ${size}\n255\n`;
  return Buffer.concat([
    Buffer.from(prefix + ' '.repeat(32_768 - size * size * 3 - Buffer.byteLength(prefix + suffix)) + suffix),
    Buffer.alloc(size * size * 3),
  ]);
}
const seeds = [previewSeedPacket(64), previewSeedPacket(65)];

/** Select only the active native state. The ASS writer freezes the exact project-time
 * paint state at t=0, preserving word timing evidence and half-open ASS boundaries
 * without mutating the stored cue/timing data.
 */
export function previewSample(input: FrameInput, atMs: number) {
  if (input.appearance.motionPreset === 'rise' || input.appearance.motionPreset === 'soft-pop') {
    return {
      captions: input.captions,
      focus: new Set(input.focusIndices),
      sampleAtMs: atMs,
    };
  }
  const state = planCaptionRenderStates(input.captions).find((item) => atMs >= item.atMs && atMs < item.endMs);
  const indices = state?.key ? state.key.split(',').map(Number) : [];
  const selected = new Set(input.focusIndices);
  return {
    captions: indices.map((index) => input.captions[index]),
    focus: new Set(indices.flatMap((index, compact) => selected.has(index) ? [compact] : [])),
    sampleAtMs: atMs,
  };
}

interface PendingFrame {
  png?: Buffer;
  bboxLog: string;
  bounds?: Bounds;
  focusBounds?: Bounds;
  resolve(frame: Omit<CaptionPreviewFrame, 'atMs'>): void;
  reject(error: Error): void;
}

export class NativePreviewWorker {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: PendingFrame;
  private reader = new PreviewPngReader();
  private line = '';
  private sequence = 0;
  closing?: Promise<void>;
  draining?: { done: Promise<void>; deadline: number };
  private finishDrain?: () => void;
  private watchdog?: ReturnType<typeof setTimeout>;
  private closed?: Promise<void>;
  private idle?: ReturnType<typeof setTimeout>;
  private writing: Promise<unknown> = Promise.resolve();
  private validating: Promise<void> = Promise.resolve();
  private readonly lastAss = new Map<string, string>();
  busy = false;
  touched = Date.now();
  readonly controller = new AbortController();

  constructor(
    readonly scope: PreviewScope,
    readonly key: string,
    readonly directory: string,
    readonly lease: FontLease,
    readonly width: number,
    readonly height: number,
    readonly focus: boolean,
    readonly alphaMode: boolean,
    readonly executable: string,
    readonly onClosed: (worker: NativePreviewWorker) => void,
  ) {}

  private start() {
    const source = `scale=${this.width}:${this.height},setsar=1,format=rgba,settb=1/1000,setpts=0`;
    const filter = previewFilter(source, this.directory, this.lease.directory, this.focus, this.alphaMode, true);
    const child = spawn(this.executable, [
      '-hide_banner', '-loglevel', 'info', '-nostats', '-nostdin',
      '-threads', '1', '-probesize', '32', '-analyzeduration', '0', '-fpsprobesize', '0',
      '-f', 'image2pipe', '-framerate', '1', '-c:v', 'ppm', '-reinit_filter', '1',
      // Keep AVIO buffering so header probes can rewind on this non-seekable
      // pipe. Direct I/O can discard the first PPM header and stall the request.
      '-blocksize', '4096', '-i', 'pipe:0',
      '-filter_complex_threads', '1', '-filter_complex', filter,
      '-map', '[png]', '-fps_mode', 'passthrough', '-c:v', 'png', '-threads', '1',
      '-flush_packets', '1', '-f', 'image2pipe', 'pipe:1',
    ], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    diagnostics.starts += 1;
    this.closed = new Promise((resolve) => child.once('close', () => resolve()));
    const failed = () => { void this.dispose(new PreviewTransportError('The persistent caption preview stopped.')); };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.on('close', failed);
    child.stdout.on('data', (chunk: Buffer) => {
      try {
        const png = this.reader.push(chunk);
        if (!png) return;
        if (!this.pending || this.pending.png || png.toString('ascii', 12, 16) !== 'IHDR' || png.readUInt32BE(16) !== this.width || png.readUInt32BE(20) !== this.height) throw new Error('Unexpected native preview dimensions.');
        this.pending.png = png; this.complete();
      } catch { void this.dispose(new PreviewTransportError('The persistent caption preview returned an invalid image.')); }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      this.line += String(chunk);
      const lines = this.line.split(/\r\n|\r|\n/);
      this.line = (lines.pop() || '').slice(-16_384);
      for (const line of lines) {
        const pending = this.pending;
        if (!pending) continue;
        if (/\[bbox@|^\s*(?:x1:|n:\d+)/.test(line)) {
          if (pending.bboxLog.length + line.length > 32_768) {
            void this.dispose(new PreviewTransportError('Caption preview exceeded its bounds log limit.'));
            return;
          }
          pending.bboxLog += line + '\n';
        }
        const ends = line.matchAll(/\[showinfo@(caption|focus)_end\s+@\s+[^\]]+\]\s+n:\s*(\d+)\b/g);
        for (const [, kind, index] of ends) {
          const box = parsePreviewBboxes(pending.bboxLog, this.width, this.height)
            .find((row) => row[1] === kind && row[2] === index);
          const bounds = box && Number(box[7]) > 0 && Number(box[8]) > 0
            ? { x: Number(box[3]), y: Number(box[5]), width: Number(box[7]), height: Number(box[8]) } : null;
          if (kind === 'caption') pending.bounds = bounds;
          else pending.focusBounds = bounds;
        }
        this.complete();
      }
    });
  }

  private complete() {
    const pending = this.pending;
    if (!pending?.png || pending.bounds === undefined || (this.focus && pending.focusBounds === undefined)) return;
    if (this.closing) return;
    this.pending = undefined;
    clearTimeout(this.watchdog);
    if (this.finishDrain) {
      this.finishDrain();
      return;
    }
    pending.resolve({ png: pending.png.toString('base64'), bounds: pending.bounds, ...(this.focus ? { focusBounds: pending.focusBounds } : {}) });
  }

  private async writeAssIfChanged(name: string, document: string) {
    // Reinitializing the filter graph re-reads this exact native ASS file. An
    // unchanged document need not be rewritten to disk on every preview seed.
    // Track text only after a successful write so a failed write cannot leave a
    // stale file falsely marked current. Workers own these private scratch files.
    if (this.lastAss.get(name) === document) return;
    this.lastAss.delete(name); // A partial write can also invalidate the previous bytes.
    await fs.writeFile(path.join(this.directory, name), document);
    this.lastAss.set(name, document);
    diagnostics.assWrites += 1;
  }

  reserve() {
    if (this.closing || this.controller.signal.aborted) throw new Error('Caption preview cancelled.');
    clearTimeout(this.idle);
    this.idle = undefined;
    this.busy = true;
  }

  private validate(input: FrameInput, signal: AbortSignal) {
    this.validating = validateCaptionOverflow({
      captions: input.captions, appearance: input.appearance, width: this.width, height: this.height,
      fontDirectory: this.lease.directory, workDir: this.directory, cacheScope: this.scope.projectId,
      signal, fontEvidence: this.lease.fontEvidence, allowBatches: false,
    });
    return this.validating;
  }

  private release() {
    this.busy = false;
    this.touched = Date.now();
    if (!this.closing) {
      this.idle = setTimeout(() => { void this.dispose(); }, 15_000);
      this.idle.unref();
    }
  }

  async render(input: FrameInput, clientSignal: AbortSignal, invalidationSignal: AbortSignal, onDrain: () => void): Promise<CaptionPreviewResult> {
    const signal = AbortSignal.any([this.controller.signal, clientSignal, invalidationSignal]);
    const invalidate = () => { void this.dispose(); };
    let detached = false;
    const abort = () => {
      if (!this.pending || this.closing || invalidationSignal.aborted) return;
      detached = true;
      const start = performance.now();
      diagnostics.drains++;
      clearTimeout(this.watchdog);
      const done = new Promise<void>((resolve) => {
        this.finishDrain = () => {
          clearTimeout(this.watchdog);
          diagnostics.lastDrainMs = Math.round(performance.now() - start);
          diagnostics.maxDrainMs = Math.max(diagnostics.maxDrainMs, diagnostics.lastDrainMs);
          this.finishDrain = undefined;
          this.draining = undefined;
          invalidationSignal.removeEventListener('abort', invalidate);
          this.release();
          resolve();
        };
      });
      this.draining = { done, deadline: start + 1000 };
      this.watchdog = setTimeout(() => { void this.dispose(); }, 1000);
      onDrain();
      this.pending.reject(clientSignal.reason);
    };
    invalidationSignal.addEventListener('abort', invalidate, { once: true });
    clientSignal.addEventListener('abort', abort, { once: true });
    try {
      if (invalidationSignal.aborted) invalidate();
      signal.throwIfAborted();
      await this.validate(input, signal);
      const appearance = captionPreviewPaintAppearance(input.appearance, input.paint);
      const paintInput = appearance === input.appearance ? input : { ...input, appearance };
      const frames: CaptionPreviewFrame[] = [];
      for (const atMs of input.timesMs) {
        signal.throwIfAborted();
        const sample = previewSample(paintInput, atMs);
        const documents = [['captions.ass', buildAssDocument(sample.captions, appearance, this.width, this.height, undefined, sample.sampleAtMs)]];
        if (this.focus) documents.push(['focus.ass', buildAssDocument(sample.captions, appearance, this.width, this.height, sample.focus, sample.sampleAtMs)]);
        this.writing = Promise.allSettled(documents.map(([name, document]) => this.writeAssIfChanged(name, document))).then((results) => {
          for (const result of results) if (result.status === 'rejected') throw result.reason;
        });
        await this.writing;
        signal.throwIfAborted();
        const frame = await new Promise<Omit<CaptionPreviewFrame, 'atMs'>>((resolve, reject) => {
          this.pending = { bboxLog: '', resolve, reject };
          this.watchdog = setTimeout(() => { void this.dispose(new PreviewTransportError('Caption preview timed out.')); },
            this.width * this.height > 2_500_000 ? 10_000 : 5000);
          try {
            if (!this.child) this.start();
            this.child!.stdin.write(seeds[this.sequence++ % 2]);
          } catch { void this.dispose(new PreviewTransportError('The persistent caption preview could not send a frame.')); }
        });
        signal.throwIfAborted();
        frames.push({ atMs, ...frame });
      }
      diagnostics.frames += frames.length;
      return { width: this.width, height: this.height, frames };
    } finally {
      clientSignal.removeEventListener('abort', abort);
      if (!detached) {
        invalidationSignal.removeEventListener('abort', invalidate);
        if (this.closing) await this.closing;
        this.release();
      }
    }
  }

  dispose(error = new Error('Caption preview cancelled.')): Promise<void> {
    if (this.closing) return this.closing;
    clearTimeout(this.idle);
    clearTimeout(this.watchdog);
    if (this.draining) diagnostics.drainKills++;
    // Publish the closing promise before a child event can re-enter disposal.
    this.closing = Promise.resolve().then(async () => {
      this.controller.abort(error);
      this.pending?.reject(error); this.pending = undefined;
      const child = this.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        child.stdin.destroy(); child.kill(this.draining ? 'SIGKILL' : undefined);
        const hardKill = setTimeout(() => child.kill('SIGKILL'), 1500);
        hardKill.unref();
        await this.closed;
        clearTimeout(hardKill);
      } else if (child) await this.closed;
      // Native bounds measurement owns these same fonts/scratch until its child
      // has closed. Aborting above stops it; await that cleanup before releasing.
      await this.validating.catch(() => {});
      await this.writing.catch(() => {});
      await fs.rm(this.directory, { recursive: true, force: true }).catch(() => {});
      this.lease.release();
      this.onClosed(this);
      this.finishDrain?.();
    });
    return this.closing;
  }

  killAtExit() { this.child?.kill(); }
}

