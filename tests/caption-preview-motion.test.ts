import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeCaptionAppearance, planCaptionRenderStates, resolveCaptionMotionGeometry,
  type CaptionAppearance, type CaptionRenderState, type CaptionSegment } from '@kcs/shared';
import { captionPreviewIdentities, captionPreviewSelection } from '../apps/web/src/caption-preview-interaction.js';
import { captionMotionCompositeStyle, captionPreviewMode, captionPreviewRequestTime, planMotionPlaybackStates } from '../apps/web/src/caption-preview-motion.js';
import { captionPreviewStateIndex } from '../apps/web/src/caption-preview-plan.js';
import { admitPreviewSessionBatch, MAX_CACHED_PREVIEW_BYTES, type ImageFrame } from '../apps/web/src/native-preview-cache.js';
import { leadingNativePreviewModeBatch, planNativePreviewBatch } from '../apps/web/src/native-preview-scheduler.js';

const presets = ['none', 'fade', 'rise', 'soft-pop'] as const;
const appearance = (motionPreset: CaptionAppearance['motionPreset'], overrides: Partial<CaptionAppearance> = {}) =>
  normalizeCaptionAppearance({ motionPreset, motionDurationMs: 160, ...overrides });
const cue = (id: string, startMs: number, endMs: number): CaptionSegment => ({ id, text: 'ខ្មែរ កម្ពុជា', startMs, endMs });
const words = (caption: CaptionSegment): CaptionSegment => ({
  ...caption,
  wordTiming: { version: 1, text: caption.text, words: [
    { id: 'first', startOffset: 0, endOffset: 5, startMs: caption.startMs + 40, endMs: caption.startMs + 170, source: 'aligned' },
    { id: 'second', startOffset: 6, endOffset: caption.text.length, startMs: caption.startMs + 220, endMs: caption.startMs + 530, source: 'aligned' },
  ] },
});
const at = (states: CaptionRenderState[], ms: number) => states[captionPreviewStateIndex(states, ms)];

for (const preset of presets) {
  for (const highlight of [false, true]) {
    test(`${preset} merges single-cue paint at Motion None sample times (word highlighting: ${highlight})`, () => {
      const captions = [words(cue('words', 100, 740)), cue('short', 800, 880)];
      const base = planCaptionRenderStates(captions, highlight);
      const exact = planCaptionRenderStates(captions, highlight, appearance(preset));
      const playback = planMotionPlaybackStates(exact, base);
      assert.deepEqual(playback.map(({ mode, requestAtMs, ...state }) => state), base);
      assert.deepEqual(playback.map(captionPreviewRequestTime), base.map((state) => state.atMs));
      assert.ok(playback.every((state) => state.mode === 'resting' && !state.cueOpacities));
      assert.deepEqual(playback.filter((state) => state.key === '1').map(({ atMs, endMs }) => [atMs, endMs]), [[800, 880]]);
      const short = at(exact, 800);
      assert.equal(short.cueOpacities?.[0]?.opacity ?? 1, 1);
      if (preset !== 'none') assert.ok(exact.length > playback.length);
      if (highlight) assert.ok(playback.some((state) => state.activeWordOffsets?.length));
    });
  }
}

test('each overlap paint stays exact, and a resting request keeps ended entrance blockers', () => {
  const captions = [cue('blocker', 80, 140), cue('incoming', 100, 740)];
  for (const preset of ['rise', 'soft-pop'] as const) {
    const look = appearance(preset);
    const base = planCaptionRenderStates(captions);
    const exact = planCaptionRenderStates(captions, false, look);
    const playback = planMotionPlaybackStates(exact, base);
    const overlaps = playback.filter((state) => state.key === '0,1');
    assert.ok(overlaps.length > 1);
    assert.deepEqual(overlaps, exact.filter((state) => state.key === '0,1').map((state) => ({ ...state, mode: 'exact' })));
    assert.notEqual(overlaps[0].cueOpacities?.[0]?.opacity, overlaps[0].cueOpacities?.[1]?.opacity);
    const afterOverlap = at(playback, 180);
    assert.equal(captionPreviewMode(afterOverlap), 'resting');
    assert.equal(captionPreviewRequestTime(afterOverlap), 140);
    assert.equal(at(exact, 180).motionTranslateY1080 ?? 0, 0);
    assert.equal(at(exact, 180).motionScale ?? 1, 1);
    assert.deepEqual(captionPreviewSelection(captions, [afterOverlap], [1], look).focusIndices, [1]);
    assert.deepEqual(captionPreviewSelection(captions, [afterOverlap], [1], look).captions.map((item) => item.startMs), [80, 100]);
  }
});

test('compositing scales a clamped Rise offset to the displayed video and leaves settled geometry neutral', () => {
  const look = appearance('rise', { positionBottomPct: 3, fontSize1080: 120, backgroundEnabled: true, backgroundPadding1080: 24 });
  const state = at(planCaptionRenderStates([cue('rise', 100, 740)], false, look), 100);
  const clamped = resolveCaptionMotionGeometry(look, 1080, 1920, state);
  assert.equal(clamped.risePixels, 0);
  assert.deepEqual(captionMotionCompositeStyle(state, clamped, 1080, 1920, 270, 480),
    { opacity: 0, transform: 'none', transformOrigin: '0 0' });
  const raised = resolveCaptionMotionGeometry(appearance('rise', { positionBottomPct: 20 }), 1080, 1920, state);
  assert.equal(raised.risePixels, 21);
  assert.equal(captionMotionCompositeStyle(state, raised, 1080, 1920, 270, 480).transform, 'translateY(5.25px)');
  const settled = at(planCaptionRenderStates([cue('rise', 100, 740)], false, look), 340);
  assert.deepEqual(captionMotionCompositeStyle(settled, resolveCaptionMotionGeometry(look, 1080, 1920, settled), 1080, 1920, 270, 480),
    { opacity: 1, transform: 'none', transformOrigin: '0 0' });
});

test('Soft Pop projects each alignment anchor and uses the compensated native scale', () => {
  for (const [alignment, x] of [['left', 13.5], ['center', 135], ['right', 256.5]] as const) {
    const look = appearance('soft-pop', { alignment, maxWidthPct: 90, positionBottomPct: 20 });
    const state = at(planCaptionRenderStates([cue('pop', 100, 740)], false, look), 100);
    const geometry = resolveCaptionMotionGeometry(look, 1080, 1920, state);
    assert.deepEqual(captionMotionCompositeStyle(state, geometry, 1080, 1920, 270, 480),
      { opacity: 0, transform: `scale(${914 / 972})`, transformOrigin: `${x}px 384px` });
  }
});

test('mode, authored preset and duration, text, word timing, blockers, and local focus scope resting identity', () => {
  const fade = appearance('fade');
  const caption = words(cue('current', 100, 740));
  const captions = [caption];
  const state = at(planCaptionRenderStates(captions, true), 150);
  const key = (look = fade, segments = captions, focused?: number[]) => captionPreviewIdentities(segments, focused, look, 'resting').keyOf(state);
  assert.notEqual(key(), captionPreviewIdentities(captions, undefined, fade, 'exact').keyOf(state));
  assert.notEqual(key(), key(appearance('rise')));
  assert.notEqual(key(), key(appearance('fade', { motionDurationMs: 320 })));
  assert.notEqual(key(), key(fade, [{ ...caption, text: `${caption.text}!` }]));
  const wordTiming = caption.wordTiming!;
  assert.notEqual(key(), key(fade, [{ ...caption, wordTiming: { ...wordTiming, words: wordTiming.words.map((word) => ({ ...word, endMs: word.endMs - 10 })) } }]));
  assert.notEqual(key(), key(fade, captions, [0]));
  assert.equal(key(), key(fade, [...captions, cue('unrelated', 900, 1540)], [1]));
  const rise = appearance('rise');
  assert.notEqual(key(rise), key(rise, [...captions, cue('blocker', 90, 120)]));
});

test('single-mode batches stop at the first mode change and leave other targets for the next request', () => {
  const captions = [cue('first', 0, 640), cue('second', 600, 1240)];
  const states = planMotionPlaybackStates(planCaptionRenderStates(captions, false, appearance('fade')), planCaptionRenderStates(captions));
  const original = planNativePreviewBatch(states, 0, new Set(), false, false, undefined, 16, false)!;
  const first = leadingNativePreviewModeBatch(original);
  assert.equal(first.kind, 'current');
  assert.deepEqual(first.states, states.slice(0, 1));
  const overlap = leadingNativePreviewModeBatch({ kind: 'prefetch', states: states.slice(1) });
  assert.ok(overlap.states.length > 1 && overlap.states.every((state) => captionPreviewMode(state) === 'exact'));
  assert.equal(captionPreviewMode(original.states.at(-1)), 'resting');
});

test('6.4 s of sequential playback requests only Motion None samples and the exact overlap palette', () => {
  const captions = Array.from({ length: 10 }, (_, i) => words(cue(String(i), i * 640 - (i === 4 ? 70 : 0), (i + 1) * 640)));
  const base = planCaptionRenderStates(captions, true);
  const simulate = (timeline: CaptionRenderState[], look: CaptionAppearance) => {
    const exact = captionPreviewIdentities(captions, undefined, look, 'exact');
    const resting = captionPreviewIdentities(captions, undefined, look, 'resting');
    const keyOf = (state: CaptionRenderState) => (captionPreviewMode(state) === 'resting' ? resting : exact).keyOf(state);
    const cache = new Set<string>();
    const requested: CaptionRenderState[] = [];
    for (let time = 0; time < 6400; time += 10) {
      const batch = planNativePreviewBatch(timeline, captionPreviewStateIndex(timeline, time), cache, true, false, keyOf, 16);
      if (!batch) continue;
      for (const state of leadingNativePreviewModeBatch(batch).states) {
        cache.add(keyOf(state));
        requested.push(state);
      }
    }
    return requested;
  };
  const baseline = simulate(base, appearance('none'));
  assert.ok(baseline.length > 10);
  const baselineTimes = new Set(baseline.map(captionPreviewRequestTime));
  for (const preset of ['fade', 'rise', 'soft-pop'] as const) {
    const look = appearance(preset);
    const exact = planCaptionRenderStates(captions, true, look);
    const requested = simulate(planMotionPlaybackStates(exact, base), look);
    const resting = requested.filter((state) => captionPreviewMode(state) === 'resting');
    const overlap = requested.filter((state) => captionPreviewMode(state) === 'exact');
    assert.ok(resting.length <= baseline.length && resting.every((state) => baselineTimes.has(captionPreviewRequestTime(state))));
    assert.ok(overlap.length > 1 && overlap.every((state) => state.key.includes(',')));
    const overlaps = exact.filter((state) => state.key.includes(','));
    assert.ok(requested.length <= baseline.length + overlaps.length, preset);
  }
});

test('both session caches share one byte budget and preserve their pinned frames atomically', () => {
  const frame = (mode: ImageFrame['mode'], bytes: number): ImageFrame => ({ appearance: appearance('fade'), atMs: 0,
    png: 'x'.repeat(bytes), bounds: null, width: 1080, height: 1920, mode, resolution: 'source' });
  const quarter = MAX_CACHED_PREVIEW_BYTES / 4;
  const old = frame('exact', quarter);
  const exact = new Map([['old exact', old], ['current exact', old]]);
  const resting = new Map([['current rest', frame('resting', quarter)]]);
  const incoming = new Map([['next rest', frame('resting', quarter * 2)]]);
  const admission = admitPreviewSessionBatch(resting, exact, incoming, new Set(['current rest']), new Set(['current exact']), 24)!;
  assert.deepEqual([...admission.other.keys()], ['current exact']);
  assert.deepEqual([...admission.cache.keys()], ['current rest', 'next rest']);
  assert.equal(admitPreviewSessionBatch(resting, exact, incoming, new Set(['current rest']), new Set(exact.keys()), 24), null);
  assert.deepEqual([...exact.keys()], ['old exact', 'current exact']);
  assert.deepEqual([...resting.keys()], ['current rest']);
});
