import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  applyCaptionLook, buildCaptionWordTiming, CAPTION_LOOKS, DEFAULT_CAPTION_APPEARANCE,
  planCaptionRenderStates, resolveCaptionMotionGeometry, resolveVideoDimensions, type VideoResolutionPreset,
} from '@kcs/shared';
import { buildAssDocument } from '../apps/server/src/services/caption-renderer.js';

const motionPresets = ['none', 'fade', 'rise', 'soft-pop'] as const;
const resolutions: VideoResolutionPreset[] = ['source', '720p', '1080p', '1440p', '2160p'];

test('ASS bytes match b46a792 for every motion preset, built-in look and resolution preset', () => {
  const cue = { id: 'first', text: 'ខ្មែរ two', startMs: 100, endMs: 740 };
  const wordTiming = buildCaptionWordTiming(cue, [
    { id: 'one', text: 'ខ្មែរ', startMs: 100, endMs: 400, spaceBefore: false, timingSource: 'stt' },
    { id: 'two', text: 'two', startMs: 400, endMs: 700, spaceBefore: true, timingSource: 'stt' },
  ]);
  assert.ok(wordTiming);
  const captions = [
    { ...cue, wordTiming },
    { id: 'overlap', text: 'ខ្មែរ {text}\\N\nកម្ពុជា', startMs: 600, endMs: 1240 },
    { id: 'third', text: 'អត្ថបទខ្មែរវែងសម្រាប់ពិនិត្យការចុះបន្ទាត់', startMs: 1300, endMs: 1940 },
  ];
  const hashes = motionPresets.map((motionPreset) => {
    const hash = createHash('sha256');
    for (const look of CAPTION_LOOKS) {
      for (const resolution of resolutions) {
        for (const [sourceWidth, sourceHeight] of [[1080, 1920], [3840, 2160], [361, 641]]) {
          const { width, height } = resolveVideoDimensions(sourceWidth, sourceHeight, resolution);
          for (const alignment of ['left', 'center', 'right'] as const) {
            const appearance = applyCaptionLook({
              ...DEFAULT_CAPTION_APPEARANCE, motionPreset, alignment,
              positionBottomPct: 3, maxWidthPct: 77, highlightMode: 'word',
            }, look.id);
            hash.update(buildAssDocument(captions, appearance, width, height));
            hash.update(buildAssDocument(captions, appearance, width, height, new Set([0]), 120));
          }
        }
      }
    }
    return hash.digest('hex');
  });
  assert.deepEqual(hashes, [
    '7799cf09d93a38d8957e4199300c5cd45f9ac1ef0816d951bbdca5c6e7e41123',
    '8a7c61c878aa7d2c0d562eccbf6e622ec94aac00aae9b44092ad7cad1f6c67e6',
    '999bc890ecb1d9cfe22075438900059499d497a1f2300a3cea57d97f31d21f46',
    '2e5eac05b35bdb038699053bb4b29890c029a01c2999095dcaaa2b3ea664c2fe',
  ]);
});

const caption = { id: 'cue', text: 'ខ្មែរ', startMs: 100, endMs: 740 };
const entranceTimes = [100, 180, 260];

function entranceStates(appearance: typeof DEFAULT_CAPTION_APPEARANCE) {
  const states = planCaptionRenderStates([caption], false, appearance);
  return entranceTimes.map((time) => states.find((state) => state.atMs <= time && time < state.endMs)!);
}

for (const fixture of [
  { width: 1080, height: 1920, side: 97, bottom: 230, rise: [21, 11, 0], narrowedWidths: [833, 858] },
  { width: 3840, height: 2160, side: 346, bottom: 259, rise: [24, 13, 0], narrowedWidths: [2959, 3047] },
  { width: 361, height: 641, side: 32, bottom: 77, rise: [7, 4, 0], narrowedWidths: [279, 287] },
]) {
  const { width, height, side, bottom, rise, narrowedWidths } = fixture;
  test(`Motion geometry preserves ASS margins and anchors at ${width}×${height}`, () => {
    for (const motionPreset of motionPresets) {
      for (const [alignment, anchorX] of [['left', side], ['center', width / 2], ['right', width - side]] as const) {
        const appearance = { ...DEFAULT_CAPTION_APPEARANCE, alignment, motionPreset };
        for (const [index, state] of entranceStates(appearance).entries()) {
          const down = motionPreset === 'rise' ? rise[index] : 0;
          const popWidth = motionPreset === 'soft-pop' ? narrowedWidths[index] : undefined;
          const expectedScale = popWidth === undefined ? 1 : popWidth / (width - 2 * side);
          assert.deepEqual(resolveCaptionMotionGeometry(appearance, width, height, state), {
            risePixels: down,
            scale: expectedScale,
            scalePct: Number((expectedScale * 100).toFixed(8)),
            softPopActive: popWidth !== undefined,
            anchorX,
            anchorY: height - bottom,
            marginL: popWidth === undefined ? 0 : Math.floor((width - popWidth) / 2),
            marginR: popWidth === undefined ? 0 : Math.ceil((width - popWidth) / 2),
            marginV: down > 0 ? bottom - down : 0,
          }, `${motionPreset} ${alignment} at ${entranceTimes[index]} ms`);
        }
      }
    }
  });
}

test('Rise uses the applied offset even when the minimum bottom margin stops some or all travel', () => {
  const appearance = {
    ...DEFAULT_CAPTION_APPEARANCE,
    motionPreset: 'rise' as const,
    positionBottomPct: 3,
    backgroundEnabled: true,
    backgroundPadding1080: 16,
  };
  const [entrance] = entranceStates(appearance);
  const partiallyClamped = resolveCaptionMotionGeometry(appearance, 1080, 1920, entrance);
  assert.equal(partiallyClamped.risePixels, 2);
  assert.equal(partiallyClamped.marginV, 56);
  const fullyClamped = resolveCaptionMotionGeometry({ ...appearance, backgroundPadding1080: 20 }, 1080, 1920, entrance);
  assert.equal(fullyClamped.risePixels, 0);
  assert.equal(fullyClamped.marginV, 63);
});
