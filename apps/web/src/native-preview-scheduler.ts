import type { CaptionRenderState } from '@kcs/shared';
import { captionPreviewMode } from './caption-preview-motion.js';
import { captionPreviewLookahead, captionPreviewPaintKey, captionPreviewStateIndex } from './caption-preview-plan.js';

export interface NativePreviewBatch {
  kind: 'current' | 'prefetch' | 'catchup';
  states: CaptionRenderState[];
}

export function leadingNativePreviewModeBatch(batch: NativePreviewBatch): NativePreviewBatch {
  const mode = captionPreviewMode(batch.states[0]);
  const nextMode = batch.states.findIndex((state) => captionPreviewMode(state) !== mode);
  return nextMode === -1 ? batch : { ...batch, states: batch.states.slice(0, nextMode) };
}

// Bound the searched window as well as each HTTP batch. Otherwise, after an
// old frame is evicted, a paused playhead can keep fetching distant or evicted
// paints instead of warming only the next few visible transitions.
export const PREVIEW_WINDOW = 9;
export const STREAM_PREVIEW_WINDOW = 20;
export const MAX_STREAM_FRAMES = 16;
export const NATIVE_PREVIEW_CATCHUP_MARGIN_MS = 25;
export const NATIVE_PREVIEW_CATCHUP_MAX_LEAD_MS = 1000;
export const streamBatchLimit = (advertised: number, highResolution: boolean) => Math.min(advertised, highResolution ? 8 : MAX_STREAM_FRAMES);

export function nativePreviewWindow(states: readonly CaptionRenderState[], index: number, streamMaxFrames = 0,
  highResolution = false, keyOf = captionPreviewPaintKey) {
  if (streamMaxFrames > 1) {
    const window: CaptionRenderState[] = [];
    const seen = new Set<string>();
    const maxPaints = streamBatchLimit(streamMaxFrames, highResolution) + (states[index]?.key ? 1 : 0);
    let drawable = 0;
    for (let i = Math.max(0, index); i < states.length && drawable < STREAM_PREVIEW_WINDOW && window.length < maxPaints; i++) {
      const state = states[i];
      if (!state.key) continue;
      drawable++;
      const key = keyOf(state);
      if (!seen.has(key)) {
        window.push(state);
        seen.add(key);
      }
    }
    return window;
  }
  // Before the first cue, its leading gap occupies the current slot.
  const start = Math.max(-1, index);
  return states.slice(Math.max(0, start), start + PREVIEW_WINDOW);
}

/** JSON waits for the whole batch, so request a missing current paint alone.
 * A stream delivers the current paint first and can warm future paints in the
 * same request without delaying presentation of the current frame. */
export function planNativePreviewBatch(
  states: readonly CaptionRenderState[],
  index: number,
  cached: ReadonlySet<string>,
  temporalPaint: boolean,
  paused = true,
  keyOf = captionPreviewPaintKey,
  streamMaxFrames = 0,
  highResolution = false,
): NativePreviewBatch | null {
  const current = index >= 0 ? states[index] : undefined;
  if (streamMaxFrames > 1) {
    const window = nativePreviewWindow(states, index, streamMaxFrames, highResolution, keyOf);
    const missing = window.filter((state) => !cached.has(keyOf(state))).slice(0, streamBatchLimit(streamMaxFrames, highResolution));
    return missing.length ? { kind: missing[0] === current ? 'current' : 'prefetch', states: missing } : null;
  }
  if (current?.key && !cached.has(keyOf(current))) {
    return { kind: 'current', states: [current] };
  }

  const wanted = captionPreviewLookahead(nativePreviewWindow(states, index), 0, cached, undefined, keyOf);
  if (!wanted.length) return null;
  return {
    kind: 'prefetch',
    states: wanted.slice(0, paused && temporalPaint ? 4 : 1),
  };
}

/** Keep the same reader through forward playback, including short gaps and
 * cached words. Returning current promotes an undelivered target in place. */
export function retainNativePreviewStream(
  states: readonly CaptionRenderState[], index: number, cached: ReadonlySet<string>, pending: ReadonlySet<string>,
  nowMs: number, previousMs: number, streamMaxFrames: number, highResolution = false, keyOf = captionPreviewPaintKey,
): 'current' | 'prefetch' | null {
  if (streamMaxFrames < 2 || !Number.isFinite(nowMs) || nowMs < previousMs) return null;
  const current = states[index];
  if (current?.key && !cached.has(keyOf(current))) return pending.has(keyOf(current)) ? 'current' : null;
  // The final frame can publish before the done event reaches the reader.
  if (!pending.size) return 'prefetch';
  const upcoming = nativePreviewWindow(states, index, streamMaxFrames, highResolution, keyOf);
  return upcoming.some((state) => state.endMs > nowMs && pending.has(keyOf(state))) ? 'prefetch' : null;
}

/** One bounded attempt to get ahead after a current paint completed too late.
 * The caller consumes the allowance even when no candidate is available. This
 * never changes the media clock or claims that slow rendering can paint every word.
 */
export function planNativePreviewCatchup(
  states: readonly CaptionRenderState[], index: number,
  cached: ReadonlySet<string>, nowMs: number, renderDurationMs: number, playbackRate: number,
  keyOf = captionPreviewPaintKey,
): NativePreviewBatch | null {
  if (index < 0 || !Number.isFinite(nowMs) || !Number.isFinite(renderDurationMs)
    || renderDurationMs <= 0 || !Number.isFinite(playbackRate) || playbackRate <= 0) return null;
  const current = states[index];
  if (!current) return null;
  // A late current render still needs its one recovery attempt when playback
  // lands on an already-cached paint. Keep those exact current pixels while
  // preparing a future interval that can outlive the measured render latency.
  // Include a small scheduling margin, but never chase an arbitrarily distant
  // paint when the renderer is too slow. Both time and state-count bounds apply.
  const leadMs = (renderDurationMs + NATIVE_PREVIEW_CATCHUP_MARGIN_MS) * playbackRate;
  if (leadMs > NATIVE_PREVIEW_CATCHUP_MAX_LEAD_MS) return null;
  const targetMs = nowMs + leadMs;
  // Prepare a complete future interval, not the tail containing the estimate.
  // A few milliseconds of response/commit jitter can consume that entire tail.
  const target = states.slice(index + 1, index + PREVIEW_WINDOW).find((state) =>
    Boolean(state.key) && state.atMs >= targetMs && state.atMs <= nowMs + NATIVE_PREVIEW_CATCHUP_MAX_LEAD_MS
    && !cached.has(keyOf(state)));
  return target ? { kind: 'catchup', states: [target] } : null;
}

/** Estimate playback render latency from the most recent usable samples. */
export function estimateNativePreviewLatencyMs(recentDurationsMs: readonly number[]): number {
  const samples = recentDurationsMs.filter((duration) => Number.isFinite(duration) && duration > 0)
    .slice(-3).sort((a, b) => a - b);
  if (samples.length === 2) return samples[0] + (samples[1] - samples[0]) / 2;
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

/** Continue catch-up while the next ordinary render would miss its interval. */
export function shouldRequestNativePreviewCatchup(
  states: readonly CaptionRenderState[],
  index: number,
  cached: ReadonlySet<string>,
  completed: { kind: NativePreviewBatch['kind']; endMs: number },
  nowMs: number,
  renderDurationMs: number,
  playbackRate: number,
  temporalPaint: boolean,
  keyOf = captionPreviewPaintKey,
): boolean {
  if ((completed.kind !== 'current' && completed.kind !== 'catchup')
    || ![completed.endMs, nowMs, renderDurationMs, playbackRate].every(Number.isFinite)
    || completed.endMs <= 0 || nowMs < 0 || renderDurationMs <= 0 || playbackRate <= 0
    || !Number.isInteger(index) || index < -1 || index >= states.length) return false;
  if (nowMs >= completed.endMs) return true;
  if (completed.kind !== 'catchup') return false;
  const leadMs = (renderDurationMs + NATIVE_PREVIEW_CATCHUP_MARGIN_MS) * playbackRate;
  if (leadMs > NATIVE_PREVIEW_CATCHUP_MAX_LEAD_MS) return false;
  const target = planNativePreviewBatch(states, index, cached, temporalPaint, false, keyOf)?.states[0];
  return Boolean(target && Number.isFinite(target.atMs) && target.endMs > target.atMs && target.endMs <= nowMs + leadMs);
}

/** A timer can cross a word boundary before a planned current fetch starts.
 * Keep a repeated paint if it still represents the live interval. */
export function expiredNativePreviewCurrent(
  states: readonly CaptionRenderState[], target: CaptionRenderState, nowMs: number,
  keyOf = captionPreviewPaintKey,
): boolean {
  if (!Number.isFinite(nowMs) || nowMs < target.endMs) return false;
  const current = states[captionPreviewStateIndex(states, nowMs)];
  return !current?.key || keyOf(current) !== keyOf(target);
}

/** Wall-time budget for a speculative singleton, including a short late grace. */
export function nativePreviewCatchupTimeoutMs(endMs: number, nowMs: number, playbackRate: number) {
  if (![endMs, nowMs, playbackRate].every(Number.isFinite) || playbackRate <= 0) return 100;
  return Math.min(1000, Math.max(100, (endMs - nowMs) / playbackRate + 100));
}

/** Keep useful singleton lookahead through cached paints and real gaps only.
 * Any unrelated missing current paint must still preempt speculative work.
 */
export function retainNativePreviewPrefetch(
  states: readonly CaptionRenderState[], index: number, cached: ReadonlySet<string>,
  pending: ReadonlySet<string>, nowMs: number,
  keyOf = captionPreviewPaintKey,
) {
  if (pending.size !== 1 || !Number.isFinite(nowMs)) return false;
  const current = index >= 0 ? states[index] : undefined;
  if (current?.key && !cached.has(keyOf(current))) return false;
  return nativePreviewWindow(states, index)
    .some((state) => Boolean(state.key) && state.endMs > nowMs && pending.has(keyOf(state)));
}
