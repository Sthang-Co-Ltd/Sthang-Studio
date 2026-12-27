import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaptionWordTiming, compileHighlightPlan, DEFAULT_CAPTION_APPEARANCE, planCaptionRenderStates, prepareCaptionTimeline,
  type CaptionSegment,
} from '@kcs/shared';
import { createAssStateComposer } from '../apps/server/src/services/caption-ass-paint.js';
import { buildAssDocument, buildPreviewAssDocuments } from '../apps/server/src/services/caption-renderer.js';

const captions: CaptionSegment[] = [
  { id: 'a', startMs: 103, endMs: 1007, text: 'ខ្មែរកម្ពុជា caption A' },
  { id: 'b', startMs: 1111, endMs: 2019, text: 'Second ខ្មែរ caption' },
  { id: 'c', startMs: 2133, endMs: 3017, text: 'បន្ទាត់ទី៣ CapCut' },
];

const appearance = {
  ...DEFAULT_CAPTION_APPEARANCE,
  motionPreset: 'fade' as const,
  motionDurationMs: 160,
  glowEnabled: true,
  glowColor: '#D7FF4F',
  glowWidth1080: 6,
  glowOpacity: 0.55,
  backgroundEnabled: true,
  backgroundColor: '#101010',
  backgroundOpacity: 0.58,
  backgroundPadding1080: 8,
};

test('plain Fade/Glow/Box segments each Khmer cue once instead of once per paint state and layer', (t) => {
  const segment = t.mock.method(Intl.Segmenter.prototype, 'segment');
  const document = buildAssDocument(captions, appearance, 1920, 1080);
  assert.equal(segment.mock.callCount(), captions.length * 2, 'word and grapheme segmentation must each run once per cue');
  assert.equal(new Set(segment.mock.calls.map(call => call.this)).size, 2, 'all cues share one segmenter per granularity');
  assert.equal((document.match(/^Dialogue:/gm) || []).length, 279);
});

const spoken = { id: 'words', startMs: 100, endMs: 1000, text: 'ខ្មែរកម្ពុជា' };
const wordTiming = buildCaptionWordTiming(spoken, [
  { id: 'first', text: 'ខ្មែរ', startMs: 100, endMs: 400, spaceBefore: false, timingSource: 'stt' },
  { id: 'second', text: 'កម្ពុជា', startMs: 500, endMs: 1000, spaceBefore: false, timingSource: 'stt' },
]);
const highlighted = { ...spoken, wordTiming };
const style = { ...appearance, highlightMode: 'word' as const, highlightColor: '#123456', textColor: '#ABCDEF' };

test('preview clocks and ASS tags each reuse one word validation per cue', (t) => {
  const segment = t.mock.method(Intl.Segmenter.prototype, 'segment');
  const timeline = prepareCaptionTimeline([highlighted], true);
  assert.equal(timeline.paintSpans?.[0].length, 2);
  const base = timeline.plan();
  const motion = timeline.plan(style);
  assert.ok(motion.states.length > base.states.length);
  assert.deepEqual(timeline.plan().states, base.states, 'each clock has an independent word cursor');
  assert.equal(segment.mock.callCount(), 1);

  segment.mock.resetCalls();
  buildAssDocument([highlighted], style, 1920, 1080);
  assert.equal(segment.mock.callCount(), 3, 'one track validation plus word and grapheme wrapping');
});

test('blank and sub-grid cues keep their source positions without triggering word validation', (t) => {
  const segment = t.mock.method(Intl.Segmenter.prototype, 'segment');
  const timeline = prepareCaptionTimeline([
    { ...highlighted, text: '  ' },
    { ...highlighted, endMs: 104 },
    { ...highlighted, startMs: NaN },
    highlighted,
  ], true);
  assert.deepEqual(timeline.paintSpans?.map(spans => spans.length), [0, 0, 0, 2]);
  assert.ok(timeline.plan(style).states.every(state => state.key === '3'));
  assert.equal(segment.mock.callCount(), 1);
});

test('word paint skips segmentation for untimed cues without hiding their text or shifting timed neighbors', (t) => {
  const segment = t.mock.method(Intl.Segmenter.prototype, 'segment');
  const plain = { ...spoken, id: 'plain', text: 'សួស្តី', timingLocked: true };
  const timeline = prepareCaptionTimeline([plain, highlighted], true);
  assert.deepEqual(timeline.paintSpans?.map(spans => spans.length), [0, 2]);
  const first = timeline.plan().states[0];
  assert.equal(first.text, 'សួស្តី\nខ្មែរកម្ពុជា');
  assert.deepEqual(first.activeWordOffsets, [{ captionIndex: 1, startOffset: 0, endOffset: 'ខ្មែរ'.length }]);
  assert.equal(segment.mock.callCount(), 1, 'only the existing track needs validation');
});

test('highlighted layers read cue offsets once across fades, pauses and word changes', () => {
  const { spans } = compileHighlightPlan(highlighted, 'measured-and-manual');
  assert.equal(spans.length, 2);
  let reads = 0;
  const counted = spans.map((span) => ({
    ...span,
    get startOffset() { reads++; return span.startOffset; },
    get endOffset() { reads++; return span.endOffset; },
  }));
  const compose = createAssStateComposer({
    captions: [highlighted], paintSpans: [counted], appearance: style,
    width: 1920, height: 1080, glowEnabled: true, glowBlur: 3,
  });
  const states = planCaptionRenderStates([highlighted], true, style);
  assert.ok(states.length > 30);
  for (const state of states) {
    const lines = compose(state, [0], '0:00:00.00,0:00:01.00').split('\n');
    assert.deepEqual(lines.map((line) => line.split(',')[3]), ['Glow', 'Background', 'Default']);
    const [glow, background, foreground] = lines;
    assert.ok(glow.includes('{\\1c&H4FFFD7&}ខ្មែរ'));
    assert.ok(background.includes('{\\1c&HEFCDAB&}ខ្មែរ'));
    assert.equal(foreground.includes('{\\1c&H563412&}ខ្មែរ'), state.atMs < 400);
    assert.equal(foreground.includes('{\\1c&H563412&}កម្ពុជា'), state.atMs >= 500);
  }
  assert.equal(reads, spans.length * 2);
});

test('repeated samples share frozen paint without leaking highlights or mask overrides', () => {
  const cues = [highlighted, { ...captions[1], startMs: 210, endMs: 590, text: '{literal}\\N\r\nខ្មែរ' }];
  const times = [99, 100, 101, 101, 210, 399, 400, 420, 500, 590, 999, 1000];
  for (const mask of [undefined, new Set([1])]) {
    const compiled = buildPreviewAssDocuments(cues, style, 361, 641, times, mask);
    assert.deepEqual(compiled.samples, times.map((time) => buildAssDocument(cues, style, 361, 641, mask, time)));
    assert.equal(compiled.document.includes('{\\1c&H563412&}'), !mask);
    assert.equal(compiled.document.includes('{\\blur'), !mask);
  }
});
