import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  hasWordTimingEvidence, normalizeCaptionAppearance, resolveVideoDimensions, validateMarkedWordTiming,
  type CaptionAppearance, type CaptionPreviewResult, type CaptionSegment,
  type VideoResolutionPreset,
} from '@kcs/shared';
import { config } from '../config.js';
import { makeTempDirectory } from './temp-directory.js';
import { parsePreviewBboxes } from './caption-preview-bbox.js';
import { validateCaptionOverflow } from './caption-overflow.js';
import type { CaptionPreviewCapabilities } from './video-export.js';
import { buildAssDocument, captionPreviewPaintAppearance, preparePreviewFonts, requireCaptionFont, type CaptionPreviewPaint } from './caption-renderer.js';
import type { FrameInput } from './native-preview-worker.js';
import { previewFilter, previewTimeFilter, probeSetparamsAlphaMode } from './preview-filter.js';
import { maxStreamPreviewFrames } from './caption-preview-stream.js';
export { maxStreamPreviewFrames, renderCaptionPreviewStream } from './caption-preview-stream.js';
export { probeSetparamsAlphaMode, resetSetparamsAlphaModeCache } from './preview-filter.js';
import { admitCaptionPreview, prepareOneShotCaptionPreview, releaseCaptionPreview, renderPersistentCaptionPreview,
  type PreviewScope } from './persistent-caption-preview.js';
import { captureCaptionPreviewDiagnostics, type CaptionPreviewDiagnostics, type CaptionPreviewDiagnosticSnapshot, type CaptionPreviewProcessDiagnostic } from './caption-preview-diagnostics.js';

export const maxPreviewFrames = 8;

interface CaptionPreviewInput extends FrameInput {
  resolution: VideoResolutionPreset;
  paint: CaptionPreviewPaint;
}

/** Inspect FFmpeg filter=ass help text for complex shaping and fontsdir support. */
export function supportsComplexAssFilterHelp(details: string): boolean {
  return /\bfontsdir\b/i.test(details)
    && /\bshaping\b/i.test(details)
    && /\bcomplex\b/i.test(details);
}

/** Validate at the local API boundary; never interpolate client strings into a filtergraph. */
export function parseCaptionPreviewInput(value: unknown, streaming = false): CaptionPreviewInput {
  const input = value as { captions?: unknown; timesMs?: unknown; resolution?: unknown; focusIndices?: unknown; appearance?: Partial<CaptionAppearance>; paint?: unknown } | null;
  if (!input || !Array.isArray(input.captions) || !Array.isArray(input.timesMs)) throw new Error('Caption preview needs captions and sample times.');
  const limit = streaming ? maxStreamPreviewFrames : maxPreviewFrames;
  if (input.timesMs.length < 1 || input.timesMs.length > limit) throw new Error(`Preview requests need between 1 and ${limit} frames.`);
  const timesMs = input.timesMs.map((time) => {
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > 1_000_000_000) throw new Error('Invalid preview time.');
    return Math.floor(time);
  });
  if (timesMs.some((time, index) => index > 0 && time <= timesMs[index - 1])) throw new Error('Preview sample times must be strictly increasing.');
  const captions: CaptionSegment[] = input.captions.map((item, index) => {
    if (!item || typeof item.text !== 'string' || typeof item.startMs !== 'number' || typeof item.endMs !== 'number'
      || !Number.isFinite(item.startMs) || !Number.isFinite(item.endMs) || item.startMs < 0 || item.endMs < item.startMs || item.endMs > 1_000_000_000) {
      throw new Error('Invalid caption in preview request.');
    }
    const rawTiming = (item as { wordTiming?: unknown }).wordTiming;
    let wordTiming: CaptionSegment['wordTiming'];
    if (hasWordTimingEvidence(rawTiming)) {
      const validated = validateMarkedWordTiming(item.text, rawTiming);
      if (!validated.ok) throw new Error('Invalid caption word timing in preview request.');
      const { basis: _basis, ...portableTiming } = validated.timing;
      wordTiming = portableTiming;
    } else if (rawTiming !== undefined) {
      const timing = rawTiming as CaptionSegment['wordTiming'];
      if (!timing || timing.version !== 1 || typeof timing.text !== 'string' || !Array.isArray(timing.words)) {
        throw new Error('Invalid caption word timing in preview request.');
      }
      const validTime = (time: unknown) => time === null || (typeof time === 'number' && Number.isFinite(time));
      const words = timing.words.map((word) => {
        if (!word || typeof word.id !== 'string' || !word.id
          || !Number.isInteger(word.startOffset) || !Number.isInteger(word.endOffset)
          || !['aligned', 'manual', 'estimated'].includes(String(word.source))
          || !validTime(word.startMs) || !validTime(word.endMs)
          || word.needsReview !== undefined && typeof word.needsReview !== 'boolean') {
          throw new Error('Invalid caption word timing in preview request.');
        }
        return {
          id: word.id,
          startOffset: word.startOffset,
          endOffset: word.endOffset,
          startMs: word.startMs,
          endMs: word.endMs,
          source: word.source,
          ...(word.needsReview === true ? { needsReview: true } : {}),
        };
      });
      wordTiming = { version: 1, text: timing.text, words };
    }
    // Only appearance evidence is needed: approval, locks, confidence and private context stay out.
    return { id: String(index), text: item.text, startMs: item.startMs, endMs: item.endMs, ...(wordTiming ? { wordTiming } : {}) };
  });
  if (!['source', '720p', '1080p', '1440p', '2160p'].includes(String(input.resolution))) throw new Error('Invalid preview resolution.');
  const focusIndices = input.focusIndices;
  if (focusIndices !== undefined && (!Array.isArray(focusIndices) || focusIndices.some((index) => !Number.isInteger(index) || index < 0 || index >= captions.length))) throw new Error('Invalid caption focus selection.');
  const paint = input.paint === undefined ? 'exact' : input.paint;
  if (paint !== 'exact' && paint !== 'resting') throw new Error('Invalid caption preview paint.');
  return { captions, timesMs, resolution: input.resolution as VideoResolutionPreset, appearance: normalizeCaptionAppearance(input.appearance), focusIndices: focusIndices as number[] | undefined, paint };
}

/** Bound subprocesses without building an unbounded queue behind rapid scrubbing. The browser
 * coalesces edits and retries a busy response; closing a project aborts its running process.
 */
export async function renderCaptionPreview(
  input: ReturnType<typeof parseCaptionPreviewInput>,
  capabilities: CaptionPreviewCapabilities,
  signals?: AbortSignal | { clientSignal?: AbortSignal; invalidationSignal?: AbortSignal },
  scope?: PreviewScope,
  diagnostics?: CaptionPreviewDiagnostics,
): Promise<CaptionPreviewResult> {
  const options = signals instanceof AbortSignal ? { clientSignal: signals } : signals;
  const clientSignal = options?.clientSignal ?? AbortSignal.any([]);
  clientSignal.throwIfAborted();
  options?.invalidationSignal?.throwIfAborted();
  if (!capabilities.subtitlesFilter) throw new Error('This local video runtime cannot render the caption preview. Run System check before exporting video.');
  requireCaptionFont(capabilities.fonts, input.appearance);
  const { width, height } = resolveVideoDimensions(capabilities.source.displayWidth, capabilities.source.displayHeight, input.resolution);
  const paintAppearance = captionPreviewPaintAppearance(input.appearance, input.paint);
  const fullMotionBatch = paintAppearance.motionPreset !== 'none' && input.timesMs.length === maxPreviewFrames;
  const request = admitCaptionPreview(scope, width, height, Boolean(input.focusIndices?.length), Boolean(scope) && !fullMotionBatch);
  const invalidationSignal = options?.invalidationSignal ? AbortSignal.any([request.invalidation.signal, options.invalidationSignal]) : request.invalidation.signal;
  const signal = AbortSignal.any([clientSignal, invalidationSignal]);
  let workDir: string | undefined;
  let fontLease: Awaited<ReturnType<typeof preparePreviewFonts>> | undefined;
  const diagnostic: CaptionPreviewDiagnosticSnapshot | undefined = diagnostics
    ? { input, startedAt: new Date().toISOString(), finishedAt: '', completed: false } : undefined;
  try {
    if (diagnostic) diagnostic.dimensions = { width, height };
    // Guard decoded-frame allocation, not output choices. Unusually large sources can select a
    // supported output resolution; no hidden downscaling is used to claim an exact preview.
    if (width * height > 33_554_432) throw new Error('This preview exceeds the local 32-megapixel safety limit. Choose a smaller video output resolution in Export.');
    // Replay prepares up to eight quantized motion paints at once. The established
    // one-shot renderer handles that full batch in a single ASS load/process and
    // is materially faster than reinitializing the persistent graph eight times.
    // Keep ordinary/smaller requests on the warm worker where it remains faster.
    if (scope && !fullMotionBatch) {
      const warm = await renderPersistentCaptionPreview(input, width, height, await probeSetparamsAlphaMode(config.ffmpegPath),
        scope, clientSignal, invalidationSignal, request);
      if (warm) return warm;
    }
    await prepareOneShotCaptionPreview(request, signal);
    const parent = path.join(config.exportDir, '.working');
    await fs.mkdir(parent, { recursive: true });
    workDir = await makeTempDirectory(parent, 'preview-');
    fontLease = await preparePreviewFonts(workDir, input.appearance);
    const fonts = fontLease.directory;
    await validateCaptionOverflow({ captions: input.captions, appearance: input.appearance, width, height, fontDirectory: fonts,
      fontEvidence: fontLease.fontEvidence, allowBatches: false, workDir, signal, cacheScope: scope?.projectId });
    const assPath = path.join(workDir, 'captions.ass');
    await fs.writeFile(assPath, buildAssDocument(input.captions, paintAppearance, width, height), 'utf8');
    signal?.throwIfAborted();
    const focus = Boolean(input.focusIndices?.length);
    if (focus) await fs.writeFile(path.join(workDir, 'focus.ass'), buildAssDocument(input.captions, paintAppearance, width, height, new Set(input.focusIndices)), 'utf8');
    const filter = previewFilter(previewTimeFilter(input.timesMs), workDir, fonts, focus, await probeSetparamsAlphaMode(config.ffmpegPath), false);
    const count = String(input.timesMs.length);
    const stderr = await runPreview([
      '-hide_banner', '-loglevel', 'info', '-nostdin', '-y',
      '-f', 'lavfi', '-i', `color=black:s=${width}x${height}:r=1,format=rgba`,
      '-filter_complex_threads', '1', '-filter_complex', filter,
      '-map', '[png]', '-frames:v', count, '-fps_mode', 'passthrough', '-c:v', 'png', '-threads', '1', path.join(workDir, '%02d.png'),
      '-map', '[minmax]', '-frames:v', count, '-f', 'null', '-',
      ...(focus ? ['-map', '[focusBounds]', '-frames:v', count, '-f', 'null', '-'] : []),
    ], signal, diagnostic);
    const bounds = parsePreviewBboxes(stderr, width, height);
    if (diagnostic) diagnostic.parsedBboxes = bounds.map((match) => Array.from(match));
    const boxFor = (kind: string, index: number) => {
      const box = bounds.find((match) => match[1] === kind && Number(match[2]) === index);
      return box && Number(box[7]) > 0 && Number(box[8]) > 0
        ? { x: Number(box[3]), y: Number(box[5]), width: Number(box[7]), height: Number(box[8]) } : null;
    };
    const frames = await Promise.all(input.timesMs.map(async (atMs, index) => {
      const image = await fs.readFile(path.join(workDir!, `${String(index + 1).padStart(2, '0')}.png`));
      return { atMs, png: image.toString('base64'), bounds: boxFor('caption', index), ...(focus ? { focusBounds: boxFor('focus', index) } : {}) };
    }));
    signal?.throwIfAborted();
    if (diagnostic) {
      diagnostic.frames = frames.map(({ png: _png, ...frame }) => frame);
      diagnostic.completed = true;
    }
    return { width, height, frames };
  } finally {
    if (diagnostics && diagnostic) {
      diagnostic.finishedAt = new Date().toISOString();
      diagnostic.workDirectory = workDir;
      diagnostic.fontDirectory = fontLease?.directory;
      await captureCaptionPreviewDiagnostics(diagnostics, diagnostic);
    }
    // Wait for process close before touching its files, particularly on Windows.
    if (workDir) await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    fontLease?.release();
    releaseCaptionPreview(request);
  }
}

function runPreview(args: string[], signal?: AbortSignal, diagnostic?: CaptionPreviewDiagnosticSnapshot): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const processDiagnostic: CaptionPreviewProcessDiagnostic | undefined = diagnostic
      ? { executable: config.ffmpegPath, args: [...args], startedAt: new Date().toISOString(), stderr: '' } : undefined;
    if (diagnostic) diagnostic.process = processDiagnostic;
    const fullStderr: Buffer[] | undefined = diagnostic ? [] : undefined;
    const child = spawn(config.ffmpegPath, args, { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    if (processDiagnostic) processDiagnostic.pid = child.pid;
    let stderr = '';
    let stopped: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      if (stopped) return;
      stopped = error;
      child.kill();
      killTimer = setTimeout(() => child.kill('SIGKILL'), 1500);
      killTimer.unref();
    };
    const abort = () => stop(new Error('Caption preview cancelled.'));
    const timeout = setTimeout(() => stop(new Error('Caption preview timed out. Your captions and source media are unchanged.')), 30_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-256_000); fullStderr?.push(Buffer.from(chunk)); });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (processDiagnostic) processDiagnostic.startErrorCode = error.code;
      stopped ||= new Error('The local caption renderer could not start. Run System check.');
    });
    child.on('close', (code, closedSignal) => {
      if (processDiagnostic) Object.assign(processDiagnostic, {
        closedAt: new Date().toISOString(), exitCode: code, signal: closedSignal,
        stderr: Buffer.concat(fullStderr!).toString('utf8'), parserStderr: stderr,
      });
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (stopped) reject(stopped);
      else if (code !== 0) reject(new Error('The local caption preview could not render. Run System check; your saved captions are unchanged.'));
      else resolve(stderr);
    });
  });
}

