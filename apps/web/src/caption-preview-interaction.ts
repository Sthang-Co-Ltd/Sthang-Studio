import { prepareCaptionMotionContext, type CaptionAppearance, type CaptionPreviewFrame, type CaptionRenderState, type CaptionSegment } from '@kcs/shared';
import { captionPreviewRequestTime, type CaptionPreviewMode } from './caption-preview-motion.js';

/** Only resample already-native pixels. Font/effect/width changes require fresh
 * pixels; there is deliberately no browser text-layout or font-metric fallback.
 */
export function captionPreviewTransform(
  previous: CaptionAppearance, next: CaptionAppearance,
  width: number, height: number, bounds: CaptionPreviewFrame['bounds'],
  displayWidth = width, displayHeight = height,
): string | undefined {
  if (!bounds || ![width, height].every((value) => Number.isFinite(value) && value > 0)) return undefined;
  for (const key of Object.keys(previous) as Array<keyof CaptionAppearance>) {
    if (key !== 'fontSize1080' && key !== 'positionBottomPct' && previous[key] !== next[key]) return undefined;
  }
  if (previous.fontSize1080 === next.fontSize1080 && previous.positionBottomPct === next.positionBottomPct) return undefined;
  const font = (size: number) => Math.round(size * height / 1080 * 10) / 10;
  const scale = font(next.fontSize1080) / font(previous.fontSize1080);
  if (!Number.isFinite(scale) || scale <= 0) return undefined;
  const bottom = (pct: number) => Math.max(8, Math.round(height * pct / 100));
  const side = Math.max(8, Math.round(width * (100 - previous.maxWidthPct) / 200));
  const x = previous.alignment === 'left' ? side : previous.alignment === 'right' ? width - side : width / 2;
  const y = height - bottom(previous.positionBottomPct);
  const tx = (1 - scale) * x;
  const ty = (1 - scale) * y + bottom(previous.positionBottomPct) - bottom(next.positionBottomPct);
  // Clipped source pixels cannot be recovered by moving/scaling an old bitmap.
  // Keep that frame stationary until the native renderer can reveal the missing ink.
  if (bounds.x <= 0 || bounds.y <= 0 || bounds.x + bounds.width >= width || bounds.y + bounds.height >= height) return undefined;
  if (scale * bounds.x + tx < 0 || scale * bounds.y + ty < 0
    || scale * (bounds.x + bounds.width) + tx > width || scale * (bounds.y + bounds.height) + ty > height) return undefined;
  return `matrix(${scale}, 0, 0, ${scale}, ${tx * displayWidth / width}, ${ty * displayHeight / height})`;
}

/** Send only evidence contributing to the requested states, including overlaps.
 * Original timecodes and original-index cache keys stay intact in the editor.
 */
export function captionPreviewSelection(
  captions: CaptionSegment[], states: CaptionRenderState[], focusIndices?: number[],
  appearance?: Pick<CaptionAppearance, 'motionPreset' | 'motionDurationMs'>,
  contextIndices = prepareCaptionMotionContext(captions, appearance),
) {
  return compactSelection(captions, contextIndices(states.flatMap(activeIndices)), focusIndices);
}

function activeIndices(state: CaptionRenderState) {
  return state.key ? state.key.split(',').map(Number) : [];
}

function compactSelection(captions: CaptionSegment[], indices: number[], focusIndices?: number[]) {
  const selected = focusIndices && new Set(focusIndices);
  return {
    captions: indices.map((index) => {
      const { text, startMs, endMs, wordTiming } = captions[index];
      return { text, startMs, endMs, ...(wordTiming ? { wordTiming } : {}) };
    }),
    focusIndices: selected && indices.flatMap((index, compact) => selected.has(index) ? [compact] : []),
  };
}

/** Only evaluate identities the scheduler visits. Repeated paints in a motion
 * palette share pixels. Timeline indices and unrelated Review targets do not
 * become part of the identity of a compact native request.
 */
export function captionPreviewIdentities(captions: CaptionSegment[], focusIndices: number[] | undefined, appearance: CaptionAppearance,
  mode: CaptionPreviewMode = 'exact',
  contextIndices = prepareCaptionMotionContext(captions, appearance),
) {
  const focused = new Set(focusIndices);
  const entries = new WeakMap<CaptionRenderState, { key: string; needsFocus: boolean }>();
  function identity(state: CaptionRenderState) {
    const known = entries.get(state);
    if (known) return known;
    const active = activeIndices(state);
    const localFocus = active.filter((index) => focused.has(index));
    const selection = compactSelection(captions, contextIndices(active), localFocus.length ? localFocus : undefined);
    const paint = state.paintKey ? [
      active.map((index) => [captions[index].startMs, captions[index].endMs]),
      state.activeWordOffsets?.map((word) => [active.indexOf(word.captionIndex), word.startOffset, word.endOffset]),
      state.cueOpacities?.map((cue) => cue.opacity), state.motionTranslateY1080, state.motionScale,
    ] : captionPreviewRequestTime(state);
    const entry = { key: JSON.stringify([mode, appearance.motionPreset, appearance.motionDurationMs, paint, selection]), needsFocus: localFocus.length > 0 };
    entries.set(state, entry);
    return entry;
  }
  return {
    keyOf: (state: CaptionRenderState) => identity(state).key,
    needsFocus: (state: CaptionRenderState) => identity(state).needsFocus,
    selection: (states: CaptionRenderState[]) => captionPreviewSelection(captions, states, focusIndices, appearance, contextIndices),
  };
}
