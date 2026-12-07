import type { CaptionAppearance, CaptionPreviewFrame, CaptionPreviewResult, CaptionRenderState, VideoResolutionPreset } from '@kcs/shared';
import type { CaptionPreviewMode } from './caption-preview-motion.js';

export type ImageFrame = CaptionPreviewFrame & { width: number; height: number; appearance: CaptionAppearance; resolution: VideoResolutionPreset; mode: CaptionPreviewMode };
export type PreviewDecodeLook = Pick<ImageFrame, 'appearance' | 'resolution'> & { mode?: CaptionPreviewMode };
export const MAX_CACHED_PREVIEW_BYTES = 32 * 1024 * 1024;
export const PREFETCH_PRESSURE_BYTES = 24 * 1024 * 1024;
export const MAX_DECODE_BYTES = 32 * 1024 * 1024;

export function previewFrameLimit(temporal: boolean, width: number, height: number) {
  return temporal || width * height > 1920 * 1080 ? 24 : 160;
}

/** Plan all removals before changing the cache. Map order tracks the least
 * recently used compressed frames, including exact frames revisited on seek.
 */
export function reservePreviewCache(cache: Map<string, ImageFrame>, pinned: ReadonlySet<string>, maxFrames: number, maxBytes: number) {
  let frames = cache.size;
  let bytes = [...cache.values()].reduce((sum, image) => sum + image.png.length, 0);
  const removals: string[] = [];
  for (const [key, image] of cache) {
    if (frames <= maxFrames && bytes <= maxBytes) break;
    if (pinned.has(key)) continue;
    removals.push(key);
    frames--;
    bytes -= image.png.length;
  }
  if (frames > maxFrames || bytes > maxBytes) return false;
  for (const key of removals) cache.delete(key);
  return true;
}

/** Commit decoded images and their required evictions as one cache replacement. */
export function admitPreviewBatch(cache: Map<string, ImageFrame>, incoming: Map<string, ImageFrame>,
  pinned: ReadonlySet<string>, maxFrames: number, speculative = false) {
  const staged = new Map(cache);
  let available = MAX_CACHED_PREVIEW_BYTES;
  for (const [key, image] of incoming) {
    staged.delete(key);
    available -= image.png.length;
  }
  if (speculative) available = Math.min(available, PREFETCH_PRESSURE_BYTES - 1);
  if (!reservePreviewCache(staged, pinned, maxFrames - incoming.size, available)) return null;
  for (const [key, image] of incoming) staged.set(key, image);
  return staged;
}

/** A mode keeps its own frame limit and pins, while both modes share the byte budget. */
export function admitPreviewSessionBatch(cache: Map<string, ImageFrame>, other: Map<string, ImageFrame>, incoming: Map<string, ImageFrame>,
  pinned: ReadonlySet<string>, otherPinned: ReadonlySet<string>, maxFrames: number, speculative = false,
) {
  const staged = admitPreviewBatch(cache, incoming, pinned, maxFrames, speculative);
  if (!staged) return null;
  const available = MAX_CACHED_PREVIEW_BYTES - [...staged.values()].reduce((sum, image) => sum + image.png.length, 0);
  const stagedOther = new Map(other);
  if (reservePreviewCache(stagedOther, otherPinned, Infinity, available)) return { cache: staged, other: stagedOther };

  // A pinned frame from the other mode can coexist with the incoming batch
  // only if the requesting mode gives up some of its own unpinned frames.
  for (const key of stagedOther.keys()) if (!otherPinned.has(key)) stagedOther.delete(key);
  const pinnedBytes = [...stagedOther.values()].reduce((sum, image) => sum + image.png.length, 0);
  if (!reservePreviewCache(staged, new Set([...pinned, ...incoming.keys()]), maxFrames, MAX_CACHED_PREVIEW_BYTES - pinnedBytes)) return null;
  return { cache: staged, other: stagedOther };
}

type DecodedBatch = { frames: Map<string, ImageFrame> } | { failure: 'aborted' | 'incomplete' | 'focus' | 'limit' };

export async function decodePreviewBatch(
  result: CaptionPreviewResult, states: CaptionRenderState[],
  identities: { keyOf(state: CaptionRenderState): string; needsFocus(state: CaptionRenderState): boolean },
  look: PreviewDecodeLook, signal: AbortSignal,
): Promise<DecodedBatch> {
  const { width, height } = result;
  if (!(width > 0 && height > 0) || result.frames.length !== states.length) return { failure: 'incomplete' };
  const frames = new Map<string, ImageFrame>();
  let bytes = 0;
  for (const state of states) {
    const frame = result.frames.find((image) => image.atMs === state.atMs);
    if (!frame || typeof frame.png !== 'string' || !frame.png) return { failure: 'incomplete' };
    if (identities.needsFocus(state) && !frame.focusBounds) return { failure: 'focus' };
    bytes += frame.png.length;
    if (bytes > MAX_CACHED_PREVIEW_BYTES) return { failure: 'limit' };
    frames.set(identities.keyOf(state), { ...frame, width, height, ...look, mode: look.mode ?? 'exact' });
  }
  const batch = [...frames.values()];
  const concurrency = Math.max(1, Math.floor(MAX_DECODE_BYTES / (width * height * 4)));
  for (let start = 0; start < batch.length; start += concurrency) {
    if (signal.aborted) return { failure: 'aborted' };
    await Promise.all(batch.slice(start, start + concurrency).map(async (frame) => {
      const image = new Image();
      image.src = `data:image/png;base64,${frame.png}`;
      await image.decode();
    }));
  }
  return signal.aborted ? { failure: 'aborted' } : { frames };
}
