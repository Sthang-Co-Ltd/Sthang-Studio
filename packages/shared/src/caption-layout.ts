import type { CaptionSegment } from './index.js';
import { compileHighlightPlan, type PaintSpan } from './word-timing.js';
import { captionGraphemes, segmentKhmerWords } from './khmer-word-segmentation.js';
import {
  captionMotionTiming, indexMotionEntrances, type CaptionMotionTiming, type MotionSettings,
} from './caption-motion-timing.js';
export { captionMotionContextIndices, prepareCaptionMotionContext } from './caption-motion-timing.js';

/** Render-only linguistic break opportunities, expressed in original UTF-16 offsets.
 * Native libass measures the actual font and width; a character count must never
 * force a newline inside an English or Khmer word. Stored text/timing stay intact.
 */
export function captionWordBreakOffsets(text: string): number[] {
  if (typeof Intl.Segmenter !== 'function' || !/\p{Script=Khmer}/u.test(text)) return [];
  const graphemes = new Set<number>();
  for (const part of captionGraphemes(text)) graphemes.add(part.index);
  const offsets: number[] = [];
  let previous: Intl.SegmentData | undefined;
  for (const word of segmentKhmerWords(text)) {
    // Keep closing punctuation with the preceding word and honor a creator's
    // explicit zero-width separator; neither is a visible space in native ASS.
    if (/^[\u200B។៕៖!?.,:;\p{Pe}\p{Pf}]+$/u.test(word.segment)) continue;
    // Older ICU grapheme rules can expose a boundary after Khmer coeng. Never
    // separate a subscript consonant or a joining/combining sequence there.
    if (word.isWordLike && previous?.isWordLike && graphemes.has(word.index)
      && /\p{Script=Khmer}/u.test(previous.segment + word.segment)
      && !/[\u17D2\u200D]$/u.test(previous.segment) && !/^[\p{M}\u200D]/u.test(word.segment)) {
      offsets.push(word.index);
    }
    previous = word;
  }
  return offsets;
}

export interface CaptionRenderState {
  atMs: number;
  endMs: number;
  key: string;
  text: string;
  /** Paint-only identity. Caption key remains the comma-separated active cue indices. */
  paintKey?: string;
  /** Ready spoken words active during this paint interval, expressed in caption UTF-16 offsets. */
  activeWordOffsets?: CaptionRenderWordOffset[];
  /** Per-cue whole-caption opacity for bounded temporal paint. Geometry remains keyed by `key`. */
  cueOpacities?: CaptionRenderCueOpacity[];
  /** Rise displacement at the 1080px reference height. Omitted when block geometry stays neutral. */
  motionTranslateY1080?: number;
  /** Whole-block Soft Pop scale. Omitted when block geometry stays neutral. */
  motionScale?: number;
}

export interface CaptionRenderWordOffset {
  captionIndex: number;
  startOffset: number;
  endOffset: number;
}

export interface CaptionRenderCueOpacity {
  captionIndex: number;
  opacity: number;
}

const FADE_LEVEL_MAX = 15;

function cueMotionOpacityLevel(atMs: number, startMs: number, endMs: number, durationMs: number) {
  if (durationMs <= 0) return FADE_LEVEL_MAX;
  const edgeDistance = Math.min(atMs - startMs, endMs - atMs);
  if (edgeDistance >= durationMs) return FADE_LEVEL_MAX;
  if (edgeDistance <= 0) return 0;
  return Math.max(0, Math.min(FADE_LEVEL_MAX, Math.floor(edgeDistance * FADE_LEVEL_MAX / durationMs + 1e-9)));
}

function cueMotionEntranceLevel(atMs: number, startMs: number, durationMs: number) {
  if (durationMs <= 0 || atMs - startMs >= durationMs) return FADE_LEVEL_MAX;
  if (atMs <= startMs) return 0;
  return Math.max(0, Math.min(FADE_LEVEL_MAX, Math.floor((atMs - startMs) * FADE_LEVEL_MAX / durationMs + 1e-9)));
}

// A chronological, non-overlapping timeline has exactly one state per cue
// plus its gaps. Overlaps and effects still use the general boundary sweep.
function plainCaptionStates(captions: CaptionSegment[]): CaptionRenderState[] | undefined {
  const states: CaptionRenderState[] = [];
  for (let index = 0; index < captions.length; index++) {
    const caption = captions[index];
    const timing = captionMotionTiming(caption, index);
    if (!timing) continue;
    const previous = states.at(-1);
    if (previous && timing.startMs < previous.endMs) return undefined;
    if (previous && timing.startMs > previous.endMs) {
      states.push({ atMs: previous.endMs, endMs: timing.startMs, key: '', text: '' });
    }
    states.push({ atMs: timing.startMs, endMs: timing.endMs, key: String(index), text: caption.text });
  }
  return states;
}

interface RenderCue extends CaptionMotionTiming {
  words?: PaintSpan[];
  nextWord: number;
}

interface CueBoundary {
  starts: RenderCue[];
  ends: RenderCue[];
}

function addMotionBoundaries(times: Set<number>, { startMs, endMs, durationMs }: CaptionMotionTiming) {
  if (!durationMs) return;
  // Mirror the 16-level fade on the ASS centisecond clock. The exit changes
  // one tick after the last frame at the current level.
  for (let level = 1; level <= FADE_LEVEL_MAX; level++) {
    const threshold = Math.ceil((durationMs * level / FADE_LEVEL_MAX) / 10) * 10;
    const fadeIn = startMs + threshold;
    const fadeOut = endMs - threshold + 10;
    if (fadeIn < endMs) times.add(fadeIn);
    if (fadeOut < endMs) times.add(fadeOut);
  }
}

function activeWords(cues: RenderCue[], time: number) {
  const offsets: CaptionRenderWordOffset[] = [];
  for (const cue of cues) {
    if (!cue.words) continue;
    // Compiled spans are ordered and non-overlapping. The clock only moves
    // forward, so each interval is retired once, even across motion steps.
    while (cue.nextWord < cue.words.length && cue.words[cue.nextWord].endMs <= time) cue.nextWord++;
    const word = cue.words[cue.nextWord];
    if (word && word.startMs <= time) {
      offsets.push({ captionIndex: cue.index, startOffset: word.startOffset, endOffset: word.endOffset });
    }
  }
  return offsets;
}

function paintMotion(state: CaptionRenderState, cues: RenderCue[], preset: NonNullable<MotionSettings['motionPreset']>, blocked: ReadonlyMap<number, number>) {
  const levels: string[] = [];
  const opacities = cues.map(({ index, startMs, endMs, durationMs }) => {
    const level = cueMotionOpacityLevel(state.atMs, startMs, endMs, durationMs);
    levels.push(`${index}:${level}`);
    return { captionIndex: index, opacity: level / FADE_LEVEL_MAX };
  });
  state.paintKey = `${state.paintKey ?? state.key}|${preset}:${levels.join(';')}`;
  state.cueOpacities = opacities;
  if (preset === 'fade') return;
  const cue = cues[0];
  if (cues.length !== 1 || blocked.has(cue.index)) {
    state.paintKey += '|geometry:neutral';
    return;
  }

  const entrance = cueMotionEntranceLevel(state.atMs, cue.startMs, cue.durationMs);
  if (preset === 'rise') state.motionTranslateY1080 = Math.round((12 * (FADE_LEVEL_MAX - entrance) / FADE_LEVEL_MAX) * 10) / 10;
  if (preset === 'soft-pop') state.motionScale = Math.round((0.94 + 0.06 * entrance / FADE_LEVEL_MAX) * 1000) / 1000;
  state.paintKey += '|geometry:' + entrance;
}

/** Only caption boundaries change the block's layout. The more frequent
 * word and motion boundaries change its paint without rebuilding the block. */
function planIntervals(captions: CaptionSegment[], spans: PaintSpan[][] | undefined, appearance?: MotionSettings) {
  const changes = new Map<number, CueBoundary>();
  const times = new Set<number>();
  function boundary(time: number) {
    let event = changes.get(time);
    if (!event) {
      event = { starts: [], ends: [] };
      changes.set(time, event);
      times.add(time);
    }
    return event;
  }
  const cues: RenderCue[] = [];
  captions.forEach((caption, index) => {
    const timing = captionMotionTiming(caption, index, appearance);
    if (!timing) return;
    const cue: RenderCue = { ...timing, nextWord: 0 };
    cues.push(cue);
    boundary(cue.startMs).starts.push(cue);
    boundary(cue.endMs).ends.push(cue);
    addMotionBoundaries(times, cue);
    for (const word of spans?.[index] ?? []) {
      const start = Math.max(cue.startMs, word.startMs);
      const end = Math.min(cue.endMs, word.endMs);
      if (end <= start) continue;
      times.add(start);
      times.add(end);
      (cue.words ??= []).push(word);
    }
  });

  const { blocked, contextIndices } = indexMotionEntrances(cues, captions.length, appearance);
  const preset = appearance?.motionPreset ?? 'none';
  const clock = [...times].sort((a, b) => a - b);
  const active = new Set<RenderCue>();
  const states: CaptionRenderState[] = [];
  let block: RenderCue[] = [];
  let key = '', text = '', hasWords = false;
  for (let i = 0; i + 1 < clock.length; i++) {
    const atMs = clock[i];
    const change = changes.get(atMs);
    if (change) {
      for (const cue of change.ends) active.delete(cue);
      for (const cue of change.starts) active.add(cue);
      block = [...active].sort((a, b) => a.index - b.index);
      key = block.map(cue => cue.index).join(',');
      text = block.map(cue => captions[cue.index].text).join('\n');
      hasWords = block.some(cue => cue.words);
    }
    const state: CaptionRenderState = { atMs, endMs: clock[i + 1], key, text };
    if (hasWords) {
      const words = activeWords(block, atMs);
      const wordKey = words.map(word => `${word.captionIndex}:${word.startOffset}-${word.endOffset}`).join(';') || 'base';
      state.paintKey = key + '|' + wordKey;
      state.activeWordOffsets = words;
    }
    if (block.length && preset !== 'none') paintMotion(state, block, preset, blocked);
    states.push(state);
  }
  return { states, contextIndices };
}

/** One immutable caption snapshot can supply the preview's resting and motion
 * clocks and the renderer's inline color tags. Never reuse it after an edit. */
export function prepareCaptionTimeline(captions: CaptionSegment[], highlightWords = false) {
  const paintSpans = highlightWords
    ? captions.map((caption, index) => {
      // Keep source indices stable without validating tracks that cannot paint.
      if (!captionMotionTiming(caption, index) || caption.wordTiming == null) return [];
      return compileHighlightPlan(caption, 'measured-and-manual').spans;
    })
    : undefined;
  function plan(appearance?: MotionSettings) {
    if (!paintSpans && (!appearance?.motionPreset || appearance.motionPreset === 'none')) {
      const states = plainCaptionStates(captions);
      if (states) return { states, contextIndices: indexMotionEntrances([], captions.length).contextIndices };
    }
    return planIntervals(captions, paintSpans, appearance);
  }
  return { paintSpans, plan };
}

export function planCaptionRenderStates(captions: CaptionSegment[], highlightWords = false, appearance?: MotionSettings) {
  return prepareCaptionTimeline(captions, highlightWords).plan(appearance).states;
}
