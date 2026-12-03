import { captionRenderTime, type CaptionSegment } from '@kcs/shared';

export function normalizeMediaTimeMs(seconds: number): number {
  return Math.round(seconds * 1e6) / 1e3;
}

/** Seek inside both the saved cue and its native half-open paint interval. */
export function captionNavigationTimeMs(
  caption: Pick<CaptionSegment, 'text' | 'startMs' | 'endMs'>, mediaDurationMs?: number,
): number {
  const duration = Number.isFinite(mediaDurationMs) ? mediaDurationMs! : Infinity;
  const start = Math.max(0, Math.min(caption.startMs, duration));
  const lower = Math.max(start, captionRenderTime(caption.startMs));
  const upper = Math.min(caption.endMs, captionRenderTime(caption.endMs), duration);
  if (!caption.text.trim() || !(lower < upper) || lower === start) return start;
  return lower + Math.min(1, (upper - lower) / 2);
}
