import type { CaptionRenderState } from '@kcs/shared';

export function captionPreviewPaintKey(state: CaptionRenderState) {
  return state.paintKey || state.key;
}

// Both playback and replay use a sorted, half-open timeline. A replay may
// begin before the first interval or inside a gap.
function firstEndingAfter(states: readonly CaptionRenderState[], timeMs: number) {
  let low = 0;
  let high = states.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (states[mid].endMs <= timeMs) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function captionPreviewStateIndex(states: readonly CaptionRenderState[], timeMs: number) {
  const index = firstEndingAfter(states, timeMs);
  return index < states.length && states[index].atMs <= timeMs ? index : -1;
}

/** Collect at most eight missing drawable paint states from a nonnegative state index.
 * An optional cue key bounds spoken-word prefetch to the currently visible block.
 */
export function captionPreviewLookahead(
  states: readonly CaptionRenderState[],
  start: number,
  skipKeys: ReadonlySet<string> = new Set(),
  cueKey?: string,
  keyOf = captionPreviewPaintKey,
) {
  const wanted: CaptionRenderState[] = [];
  const seen = new Set(skipKeys);
  for (let index = start; index < states.length && wanted.length < 8; index += 1) {
    const state = states[index];
    if (cueKey !== undefined && state.key !== cueKey) break;
    if (!state.key) continue;
    const paintKey = keyOf(state);
    if (seen.has(paintKey)) continue;
    seen.add(paintKey);
    wanted.push(state);
  }
  return wanted;
}

/** Exact replay prepares at most two eight-frame requests. Resting playback
 * supplies its own smaller limit and excludes exact overlap frames. */
export function captionPreviewReplayStates(
  states: readonly CaptionRenderState[], startMs: number, endMs: number,
  limit = 16, keyOf: (state: CaptionRenderState) => string | undefined = captionPreviewPaintKey,
) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const selected: CaptionRenderState[] = [];
  const seen = new Set<string>();
  for (let i = firstEndingAfter(states, startMs); i < states.length && selected.length < limit; i++) {
    const state = states[i];
    if (state.atMs >= endMs) break;
    if (!state.key) continue;
    const key = keyOf(state);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    selected.push(state);
  }
  return selected;
}

/** Pixels occupied by object-fit: contain video, excluding letterbox/pillarbox space. */
export function containedVideoFrame(width: number, height: number, videoWidth: number, videoHeight: number) {
  if (![width, height, videoWidth, videoHeight].every((value) => Number.isFinite(value) && value > 0)) return null;
  const scale = Math.min(width / videoWidth, height / videoHeight);
  const frameWidth = videoWidth * scale;
  const frameHeight = videoHeight * scale;
  return { x: (width - frameWidth) / 2, y: (height - frameHeight) / 2, width: frameWidth, height: frameHeight };
}
