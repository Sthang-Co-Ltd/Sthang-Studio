import type { CaptionMotionGeometry, CaptionRenderState } from '@kcs/shared';

export type CaptionPreviewMode = 'exact' | 'resting';
type PlaybackState = CaptionRenderState & { mode: CaptionPreviewMode; requestAtMs?: number };

export function captionPreviewMode(state?: CaptionRenderState & Partial<PlaybackState>): CaptionPreviewMode {
  return state?.mode ?? 'exact';
}

export function captionPreviewRequestTime(state: CaptionRenderState & Partial<PlaybackState>) {
  return state.requestAtMs ?? state.atMs;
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
