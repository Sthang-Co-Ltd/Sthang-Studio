import type { CaptionSegment } from './index.js';
import { captionRenderTime, type CaptionAppearance } from './caption-settings.js';

export type MotionSettings = Pick<CaptionAppearance, 'motionPreset' | 'motionDurationMs'>;

const DEFAULT_FADE_DURATION_MS = 160;
const MAX_FADE_DURATION_MS = 400;

function cueMotionDurationMs(startMs: number, endMs: number, appearance?: MotionSettings) {
  if (!appearance?.motionPreset || appearance.motionPreset === 'none') return 0;
  // At common 25/30/60fps rates, very short cues may have only one or two encoded
  // frames. Animating from zero opacity can erase every visible frame. Treat cues
  // up to 80ms as instant: full paint at saved geometry for the whole half-open cue.
  if (endMs - startMs <= 80) return 0;
  const requested = Number.isFinite(Number(appearance.motionDurationMs)) ? Number(appearance.motionDurationMs) : DEFAULT_FADE_DURATION_MS;
  const requestedOnGrid = Math.floor(Math.max(0, Math.min(MAX_FADE_DURATION_MS, requested)) / 10) * 10;
  // Round down so neither side can consume more than half of a bounded cue.
  const halfCueOnGrid = Math.floor((endMs - startMs) / 20) * 10;
  return Math.max(0, Math.min(requestedOnGrid, halfCueOnGrid));
}

export interface CaptionMotionTiming {
  index: number;
  startMs: number;
  endMs: number;
  durationMs: number;
}

export function captionMotionTiming(caption: CaptionSegment, index: number, appearance?: MotionSettings): CaptionMotionTiming | null {
  const startMs = captionRenderTime(caption.startMs);
  const endMs = captionRenderTime(caption.endMs);
  if (!caption.text.trim() || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return { index, startMs, endMs, durationMs: cueMotionDurationMs(startMs, endMs, appearance) };
}

function changesGeometry(appearance?: MotionSettings) {
  return appearance?.motionPreset === 'rise' || appearance?.motionPreset === 'soft-pop';
}

/** Full rendering and compact preview must agree about a cue whose entrance
 * overlapped a neighbor, even when that neighbor has since disappeared. */
export function indexMotionEntrances(timings: CaptionMotionTiming[], count: number, appearance?: MotionSettings) {
  const sorted = changesGeometry(appearance)
    ? [...timings].sort((a, b) => a.startMs - b.startMs || a.index - b.index)
    : [];
  const blocked = new Map<number, number>();
  const priorEnd = new Float64Array(sorted.length);
  let latestEnd = -Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const { index, startMs, endMs, durationMs } = sorted[i];
    priorEnd[i] = latestEnd;
    const nextStart = sorted[i + 1]?.startMs ?? Infinity;
    if (durationMs > 0 && (latestEnd > startMs || nextStart < startMs + durationMs)) blocked.set(index, i);
    latestEnd = Math.max(latestEnd, endMs);
  }

  function contextIndices(indices: readonly number[]) {
    const selected = new Set(indices.filter(i => Number.isInteger(i) && i >= 0 && i < count));
    // Only expand original targets, never the neighbors added as context.
    for (const index of [...selected]) {
      const position = blocked.get(index);
      if (position === undefined) continue;
      const { startMs, durationMs } = sorted[position];
      // Earlier cues can nest. Stop only when *all* earlier ends are out of range.
      for (let i = position - 1; i >= 0 && priorEnd[i + 1] > startMs; i--) {
        if (sorted[i].endMs > startMs) selected.add(sorted[i].index);
      }
      for (let i = position + 1; i < sorted.length && sorted[i].startMs < startMs + durationMs; i++) {
        selected.add(sorted[i].index);
      }
    }
    return [...selected].sort((a, b) => a - b);
  }
  return { blocked, contextIndices };
}

export function prepareCaptionMotionContext(captions: CaptionSegment[], appearance?: MotionSettings) {
  const timings = changesGeometry(appearance)
    ? captions.flatMap((caption, i) => captionMotionTiming(caption, i, appearance) ?? [])
    : [];
  return indexMotionEntrances(timings, captions.length, appearance).contextIndices;
}

export function captionMotionContextIndices(captions: CaptionSegment[], indices: readonly number[], appearance?: MotionSettings) {
  return prepareCaptionMotionContext(captions, appearance)(indices);
}
