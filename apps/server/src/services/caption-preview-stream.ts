import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveVideoDimensions, type CaptionPreviewFrame } from '@kcs/shared';
import { config } from '../config.js';
import { checkCaptionOverflowBudget, validateCaptionOverflow } from './caption-overflow.js';
import type { parseCaptionPreviewInput } from './caption-preview.js';
import { buildPreviewAssDocuments, captionPreviewPaintAppearance, preparePreviewFonts, requireCaptionFont } from './caption-renderer.js';
import { streamNativePreviewFrames } from './native-preview-stream.js';
import { admitCaptionPreview, prepareOneShotCaptionPreview, releaseCaptionPreview, type PreviewScope } from './persistent-caption-preview.js';
import { previewFrameCache } from './preview-frame-cache.js';
import { probeSetparamsAlphaMode } from './preview-filter.js';
import type { FontLease } from './preview-font-cache.js';
import type { CaptionPreviewCapabilities } from './video-export.js';

export const maxStreamPreviewFrames = 16;
type StreamEvent = { type: 'meta'; width: number; height: number } | ({ type: 'frame' } & CaptionPreviewFrame) | { type: 'done' };

async function stagedFontSignature(lease: FontLease) {
  if (lease.fontEvidence) return lease.fontEvidence.signature;
  // Font staging can fall back to private copies. Identify those exact bytes too.
  const hash = createHash('sha256');
  for (const name of (await fs.readdir(lease.directory)).sort()) {
    hash.update(name).update('\0').update(await fs.readFile(path.join(lease.directory, name))).update('\0');
  }
  return hash.digest('hex');
}

export async function renderCaptionPreviewStream(input: ReturnType<typeof parseCaptionPreviewInput>,
  capabilities: CaptionPreviewCapabilities, signals: { clientSignal?: AbortSignal; invalidationSignal?: AbortSignal },
  scope: PreviewScope, emit: (event: StreamEvent) => void) {
  signals.clientSignal?.throwIfAborted();
  signals.invalidationSignal?.throwIfAborted();
  if (!capabilities.subtitlesFilter) throw new Error('This local video runtime cannot render the caption preview. Run System check before exporting video.');
  requireCaptionFont(capabilities.fonts, input.appearance);
  const { width, height } = resolveVideoDimensions(capabilities.source.displayWidth, capabilities.source.displayHeight, input.resolution);
  if (width * height > 33_554_432) throw new Error('This preview exceeds the local 32-megapixel safety limit. Choose a smaller video output resolution in Export.');
  if (!input.timesMs.length || input.timesMs.length > maxStreamPreviewFrames) throw new Error('Preview requests need between 1 and 16 frames.');
  const hasFocus = Boolean(input.focusIndices?.length);
  const request = admitCaptionPreview(scope, width, height, hasFocus, false);
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, request.invalidation.signal,
    ...[signals.clientSignal, signals.invalidationSignal].filter((item): item is AbortSignal => !!item)]);
  const tasks: Promise<void>[] = [];
  let directory: string | undefined;
  let lease: FontLease | undefined;
  try {
    checkCaptionOverflowBudget({ captions: input.captions, width, height });
    await prepareOneShotCaptionPreview(request, signal);
    const parent = path.join(config.exportDir, '.working');
    await fs.mkdir(parent, { recursive: true });
    directory = await fs.mkdtemp(path.join(parent, 'preview-stream-'));
    lease = await preparePreviewFonts(directory, input.appearance);
    const alphaMode = await probeSetparamsAlphaMode(config.ffmpegPath);
    const fontSignature = await stagedFontSignature(lease);
    signal.throwIfAborted();
    // Resting PNGs can be shared across motion presets, but every request must
    // pass validation under its own authored motion and caption context.
    const validate = () => validateCaptionOverflow({ captions: input.captions, appearance: input.appearance, width, height,
      fontDirectory: lease!.directory, fontEvidence: lease!.fontEvidence, workDir: directory!, cacheScope: scope.projectId,
      allowBatches: false, signal });
    if (input.paint === 'resting') {
      await validate();
      signal.throwIfAborted();
    }
    const paintAppearance = captionPreviewPaintAppearance(input.appearance, input.paint);
    const paint = buildPreviewAssDocuments(input.captions, paintAppearance, width, height, input.timesMs);
    const focus = hasFocus ? buildPreviewAssDocuments(input.captions, paintAppearance, width, height, input.timesMs, new Set(input.focusIndices)) : undefined;
    const identity = createHash('sha256').update(JSON.stringify([scope.projectId, scope.mediaIdentity, width, height, alphaMode, fontSignature, config.ffmpegPath]));
    const frames = input.timesMs.map((atMs, index) => {
      const key = identity.copy().update(JSON.stringify([paint.samples[index], focus?.samples[index] ?? ''])).digest('hex');
      return { atMs, key, frame: previewFrameCache.get(scope.projectId, key) };
    });
    const missing = frames.filter((item) => !item.frame);
    let validated = false;
    let next = 0;
    const flush = () => {
      while (validated && next < frames.length && frames[next].frame) {
        signal.throwIfAborted();
        const { atMs, frame } = frames[next++];
        emit({ type: 'frame', atMs, ...frame!, png: frame!.png.toString('base64') });
      }
    };
    if (missing.length) {
      await fs.writeFile(path.join(directory, 'captions.ass'), paint.document);
      if (focus) await fs.writeFile(path.join(directory, 'focus.ass'), focus.document);
      tasks.push(streamNativePreviewFrames(missing.map((item) => item.atMs), width, height, directory, lease.directory,
        hasFocus, alphaMode, signal, (index, frame) => {
          const item = missing[index];
          item.frame = frame;
          if (validated) previewFrameCache.put(scope.projectId, item.key, frame);
          flush();
        }));
    }
    const validation = input.paint === 'resting' ? Promise.resolve() : validate();
    tasks.push(validation.then(() => {
      signal.throwIfAborted();
      validated = true;
      emit({ type: 'meta', width, height });
      signal.throwIfAborted();
      for (const item of missing) if (item.frame) previewFrameCache.put(scope.projectId, item.key, item.frame);
      flush();
    }));
    await Promise.all(tasks);
    signal.throwIfAborted();
    emit({ type: 'done' });
  } catch (error) {
    cancel.abort();
    await Promise.allSettled(tasks); // A killed native process still owns its fonts and scratch until close.
    throw error;
  } finally {
    if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    lease?.release();
    releaseCaptionPreview(request);
  }
}
