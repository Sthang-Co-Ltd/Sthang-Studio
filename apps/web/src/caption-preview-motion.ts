import type { CaptionMotionGeometry, CaptionRenderState, CaptionSegment } from '@kcs/shared';
import { captionPreviewPaintKey } from './caption-preview-plan.js';

export type CaptionPreviewMode = 'exact' | 'resting';
type PlaybackState = CaptionRenderState & { mode: CaptionPreviewMode; requestAtMs?: number };

export function captionPreviewMode(state?: CaptionRenderState & Partial<PlaybackState>): CaptionPreviewMode {
  return state?.mode ?? 'exact';
}

export function captionPreviewRequestTime(state: CaptionRenderState & Partial<PlaybackState>) {
  return state.requestAtMs ?? state.atMs;
}

export function singleCueMotion(state: CaptionRenderState | undefined, captions: readonly CaptionSegment[]) {
  if (!state?.key || state.key.includes(',')) return;
  const opacity = state.cueOpacities?.[0];
  if (!opacity) return;
  const cue = captions[opacity.captionIndex];
  if (!cue) return;
  // Use the same centisecond boundaries as the ASS planner. Entrance and exit
  // are bounded to opposite halves, even when a cue has no settled interval.
  const midpoint = (Math.round(cue.startMs / 10) + Math.round(cue.endMs / 10)) * 5;
  const direction = state.atMs < midpoint ? 'entrance' as const : 'exit' as const;
  return { cue, direction, opacity: opacity.opacity };
}

/** Include the paused paint and the first endpoint, stopping at overlap edges. */
export function pausedExactRampTail(exactStates: readonly CaptionRenderState[], index: number,
  captions: readonly CaptionSegment[], maxFrames: number) {
  const current = exactStates[index];
  const ramp = singleCueMotion(current, captions);
  if (!ramp || ramp.opacity <= 0 || ramp.opacity >= 1) return [];
  const tail: CaptionRenderState[] = [];
  const seen = new Set<string>();
  for (let i = index; i < exactStates.length && tail.length < maxFrames; i++) {
    const state = exactStates[i];
    if (state.key !== current.key) break;
    const opacity = state.cueOpacities?.[0]?.opacity;
    if (opacity === undefined || (ramp.direction === 'entrance' ? opacity < ramp.opacity : opacity > ramp.opacity)) break;
    const paint = captionPreviewPaintKey(state);
    if (!seen.has(paint)) {
      tail.push(state);
      seen.add(paint);
    }
    if (opacity === (ramp.direction === 'entrance' ? 1 : 0)) break;
  }
  return tail;
}

/** Keep the authored clock for presentation. Sample native resting pixels at
 * the same boundary that Motion None would request, including word paint. */
export function planMotionPlaybackStates(motionStates: CaptionRenderState[], baseStates: CaptionRenderState[]): PlaybackState[] {
  const playback: PlaybackState[] = [];
  let baseIndex = 0;
  for (const motion of motionStates) {
    while (baseStates[baseIndex].endMs <= motion.atMs) baseIndex++;
    if (motion.key.includes(',')) {
      playback.push({ ...motion, mode: 'exact' });
      continue;
    }
    const base = baseStates[baseIndex];
    const previous = playback.at(-1);
    if (previous?.mode === 'resting' && previous.endMs === motion.atMs
      && previous.key === base.key && previous.paintKey === base.paintKey) {
      previous.endMs = motion.endMs;
      continue;
    }
    playback.push({ ...base, mode: 'resting', requestAtMs: base.atMs, atMs: motion.atMs, endMs: motion.endMs });
  }
  return playback;
}

export function captionMotionCompositeStyle(
  state: CaptionRenderState, geometry: CaptionMotionGeometry,
  canvasW: number, canvasH: number, displayW: number, displayH: number,
) {
  return {
    opacity: state.cueOpacities?.[0]?.opacity ?? 1,
    transform: geometry.risePixels > 0 ? `translateY(${geometry.risePixels * displayH / canvasH}px)`
      : geometry.softPopActive ? `scale(${geometry.scale})` : 'none',
    transformOrigin: geometry.softPopActive
      ? `${geometry.anchorX * displayW / canvasW}px ${geometry.anchorY * displayH / canvasH}px` : '0 0',
  };
}
