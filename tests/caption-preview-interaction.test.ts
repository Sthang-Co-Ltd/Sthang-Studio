import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CAPTION_APPEARANCE as a, planCaptionRenderStates, prepareCaptionTimeline } from '@kcs/shared';
import { captionPreviewIdentities, captionPreviewSelection, captionPreviewTransform } from '../apps/web/src/caption-preview-interaction.js';
import { admitPreviewBatch, decodePreviewBatch, previewFrameLimit } from '../apps/web/src/native-preview-cache.js';
import { PreviewPngReader, previewSeedPacket, previewSample } from '../apps/server/src/services/persistent-caption-preview.js';

const bounds = { x: 120, y: 220, width: 300, height: 70 };

test('a cache identity follows the local cue, temporal paint and focus selection across unrelated edits', () => {
  const captions = [
    { id: 'a', text: 'Outside overlap', startMs: 0, endMs: 200 },
    { id: 'b', text: 'First overlap', startMs: 300, endMs: 900 },
    { id: 'c', text: 'Second overlap', startMs: 300, endMs: 900 },
  ];
  const states = planCaptionRenderStates(captions);
  const overlap = states.at(-1)!;
  const first = captionPreviewIdentities(captions, [1], a);
  const second = captionPreviewIdentities(captions, [2], a);
  assert.equal(first.keyOf(states[0]), second.keyOf(states[0]));
  assert.equal(first.needsFocus(states[0]), false);
  assert.equal(first.needsFocus(overlap), true);
  assert.notEqual(first.keyOf(overlap), second.keyOf(overlap));
  const edited = captions.map((c, i) => i === 0 ? { ...c, text: 'Edited' } : c);
  const updated = captionPreviewIdentities(edited, [1], a);
  const newStates = planCaptionRenderStates(edited);
  assert.notEqual(updated.keyOf(newStates[0]), first.keyOf(states[0]));
  assert.equal(updated.keyOf(newStates.at(-1)!), first.keyOf(overlap));
  const fade = { ...a, motionPreset: 'fade' as const, motionDurationMs: 80 };
  const motion = planCaptionRenderStates(captions, false, fade).filter((s) => s.key === '0');
  const identities = captionPreviewIdentities(captions, undefined, fade);
  assert.notEqual(identities.keyOf(motion[0]), identities.keyOf(motion[1]));
  assert.equal(new Set(motion.map(identities.keyOf)).size, new Set(motion.map((s) => s.paintKey)).size);
});

test('motion frame identities and native requests share the prepared overlap index', () => {
  const look = { ...a, motionPreset: 'rise' as const, motionDurationMs: 160 };
  let unrelatedReads = 0;
  const captions = [
    { id: 'target', text: 'Target', startMs: 400, endMs: 900 },
    { id: 'past', text: 'Blocker', startMs: 200, endMs: 420 },
    { id: 'other', get text() { unrelatedReads++; return 'Other'; }, startMs: 1000, endMs: 1500 },
  ];
  const { states, contextIndices } = prepareCaptionTimeline(captions).plan(look);
  const visible = states.filter(state => state.key === '0');
  assert.ok(visible.length > 2);
  unrelatedReads = 0;
  for (const mode of ['exact', 'resting'] as const) {
    const identities = captionPreviewIdentities(captions, [0, 2], look, mode, contextIndices);
    for (const state of visible) {
      assert.ok(identities.needsFocus(state));
      assert.ok(identities.keyOf(state).includes('Blocker'));
    }
    const request = identities.selection(visible);
    assert.deepEqual(request.captions.map(caption => caption.text), ['Target', 'Blocker']);
    assert.deepEqual(request.focusIndices, [0]);
  }
  assert.equal(unrelatedReads, 0);
});

test('cache limits follow output area and focus-masked frames require their own bounds', async () => {
  assert.equal(previewFrameLimit(false, 1080, 1920), 160);
  assert.equal(previewFrameLimit(false, 1920, 1080), 160);
  assert.equal(previewFrameLimit(false, 3840, 2160), 24);
  assert.equal(previewFrameLimit(true, 640, 360), 24);
  const states = [{ atMs: 0, endMs: 1000, text: 'cue', key: '0' }];
  const result = { width: 640, height: 360, frames: [{ atMs: 0, png: 'pending', bounds, focusBounds: null }] };
  const decoded = await decodePreviewBatch(result, states, { keyOf: (s) => s.key, needsFocus: () => true },
    { appearance: a, resolution: 'source' }, new AbortController().signal);
  assert.deepEqual(decoded, { failure: 'focus' });
});

test('decode batches share 32 MiB across simultaneous images and allow one oversized frame', async () => {
  let active = 0, peak = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: class {
    async decode() {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
    }
  } });
  try {
    const states = Array.from({ length: 8 }, (_, i) => ({ key: String(i), text: 'cue', atMs: i * 100, endMs: (i + 1) * 100 }));
    const frames = states.map(({ atMs }) => ({ atMs, png: 'sample', bounds }));
    for (const [width, height, expected] of [[1920, 1080, 4], [4096, 2160, 1]]) {
      peak = 0;
      const decoded = await decodePreviewBatch({ width, height, frames }, states, { keyOf: (s) => s.key, needsFocus: () => false },
        { appearance: a, resolution: 'source' }, new AbortController().signal);
      assert.equal(peak, expected);
      assert.equal('frames' in decoded && decoded.frames.size, 8);
    }
  } finally {
    if (original) Object.defineProperty(globalThis, 'Image', original);
    else Reflect.deleteProperty(globalThis, 'Image');
  }
});

test('batch admission protects the playhead window and leaves existing frames intact on refusal', () => {
  const frame = { width: 640, height: 360, resolution: 'source' as const, appearance: a, atMs: 0, bounds, png: 'sample' };
  const cache = new Map([['old', frame], ['current', frame], ['next', frame]]);
  const incoming = new Map([['future', frame]]);
  const pinned = new Set(['current', 'next']);
  assert.equal(admitPreviewBatch(cache, incoming, pinned, 2, true), null);
  assert.deepEqual([...cache.keys()], ['old', 'current', 'next']);
  assert.deepEqual([...admitPreviewBatch(cache, incoming, pinned, 3, true)!.keys()], ['current', 'next', 'future']);
});
test('position interpolation uses rounded native margins projected into displayed video pixels', () => {
  const next = { ...a, positionBottomPct: a.positionBottomPct + 10 };
  assert.equal(captionPreviewTransform(a, next, 640, 360, bounds, 320, 180), 'matrix(1, 0, 0, 1, 0, -18)');
  assert.equal(captionPreviewTransform(a, next, 640, 360, bounds, 1280, 720), 'matrix(1, 0, 0, 1, 0, -72)');
});
test('size interpolation anchors at the ASS alignment and uses the rounded native font size', () => {
  for (const alignment of ['left', 'center', 'right'] as const) {
    const before = { ...a, alignment };
    const next = { ...before, fontSize1080: before.fontSize1080 + 5 };
    const value = captionPreviewTransform(before, next, 640, 360, bounds)!;
    assert.ok(value?.startsWith('matrix('));
    const [sx, , , sy, tx, ty] = value.slice(7, -1).split(',').map(Number);
    const anchorX = alignment === 'center' ? 320 : alignment === 'left' ? Math.max(8, Math.round(640 * (100 - a.maxWidthPct) / 200)) : 640 - Math.max(8, Math.round(640 * (100 - a.maxWidthPct) / 200));
    const anchorY = 360 - Math.max(8, Math.round(360 * a.positionBottomPct / 100));
    assert.equal(sx, sy);
    assert.ok(Math.abs(anchorX * sx + tx - anchorX) < 1e-8);
    assert.ok(Math.abs(anchorY * sy + ty - anchorY) < 1e-8);
  }
});
test('clipped images, changed typography/effects and exact frames are never falsely interpolated', () => {
  assert.equal(captionPreviewTransform(a, a, 640, 360, bounds), undefined);
  assert.equal(captionPreviewTransform(a, { ...a, fontSize1080: 80, textColor: '#ABCDEF' }, 640, 360, bounds), undefined);
  assert.equal(captionPreviewTransform(a, { ...a, maxWidthPct: 45 }, 640, 360, bounds), undefined);
  assert.equal(captionPreviewTransform(a, { ...a, positionBottomPct: 50 }, 640, 360, { ...bounds, y: 0 }), undefined);
  assert.equal(captionPreviewTransform(a, { ...a, positionBottomPct: 82 }, 640, 360, bounds), undefined);
});
test('interactive payload contains just the active overlap, remapping focus without private metadata', () => {
  const captions = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), text: `cue ${i}`, startMs: i * 1000, endMs: (i + 1) * 1000 + 500, approved: true }));
  const active = planCaptionRenderStates(captions).filter((state) => state.atMs === 20_000);
  const selected = captionPreviewSelection(captions, active, [20]);
  assert.deepEqual(selected.focusIndices, [1]);
  assert.deepEqual(selected.captions.map((c) => c.text), ['cue 19', 'cue 20']);
  assert.deepEqual(Object.keys(selected.captions[0]), ['text', 'startMs', 'endMs']);
  assert.equal(captions[20].startMs, 20_000);
  const sample = previewSample({ ...selected, captions: selected.captions.map((c, i) => ({ ...c, id: String(i) })), timesMs: [20_000], appearance: a }, 20_000);
  assert.deepEqual(sample.captions.map((c) => [c.startMs, c.endMs]), [[19_000, 20_500], [20_000, 21_500]]);
  assert.equal(sample.sampleAtMs, 20_000);
  assert.deepEqual([...sample.focus], [1]);
});
test('interactive payload carries only the word timing needed by native paint', () => {
  const caption = {
    id: 'timed',
    text: 'ខ្មែរកម្ពុជា',
    startMs: 0,
    endMs: 1000,
    approved: true,
    wordTiming: {
      version: 1 as const,
      text: 'ខ្មែរកម្ពុជា',
      words: [
        { id: 'a', startOffset: 0, endOffset: 5, startMs: 100, endMs: 400, source: 'aligned' as const },
        { id: 'b', startOffset: 5, endOffset: 12, startMs: 500, endMs: 800, source: 'aligned' as const },
      ],
    },
  };
  const selected = captionPreviewSelection([caption], planCaptionRenderStates([caption], true));
  assert.deepEqual(selected.captions, [{
    text: caption.text,
    startMs: 0,
    endMs: 1000,
    wordTiming: caption.wordTiming,
  }]);
  assert.equal('approved' in selected.captions[0], false);
});
test('persistent pipe packets are complete and PNG framing tolerates fragmentation but rejects oversized/trailing data', () => {
  for (const size of [64, 65] as const) {
    const packet = previewSeedPacket(size);
    assert.equal(packet.length, 32768);
    assert.ok(packet.subarray(0, -size * size * 3).toString().endsWith(`\n${size} ${size}\n255\n`));
  }
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==', 'base64');
  const reader = new PreviewPngReader();
  for (let i = 0; i < png.length - 1; i++) assert.equal(reader.push(png.subarray(i, i + 1)), null);
  assert.deepEqual(reader.push(png.subarray(-1)), png);
  assert.deepEqual(reader.push(png), png);
  assert.throws(() => new PreviewPngReader(16).push(png), /safety limit/);
  assert.throws(() => new PreviewPngReader().push(Buffer.concat([png, Buffer.from('x')])), /Unexpected/);
  assert.throws(() => new PreviewPngReader().push(Buffer.alloc(8)), /Invalid/);
});
