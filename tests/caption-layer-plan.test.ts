import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CAPTION_LAYER_STANDARD_RATES, captionLayerFrameCount, captionLayerTimescale, snapCaptionLayerFrameRate } from '@kcs/shared';
import { patchMovPngDepth24To32 } from '../apps/server/src/services/caption-layer-mux.js';
import { buildCompactCaptionLayerAss, planCaptionLayerTimeline, type CaptionLayerPlan } from '../apps/server/src/services/caption-layer-plan.js';

const header = '\uFEFF[Script Info]\r\nPlayResX: 321\r\n\r\n[Events]\r\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n';
const cue = (start: string, end: string, text: string, layer = 0) =>
  `Dialogue: ${layer},${start},${end},Default,,0,0,0,,${text}\r\n`;

function expand(plan: CaptionLayerPlan) {
  assert.equal(plan.runs.reduce((total, run) => total + run.count, 0), plan.frameCount);
  assert.ok(plan.runs.every((run, index) => run.count > 0 && run.slotIndex !== plan.runs[index - 1]?.slotIndex));
  return plan.runs.flatMap(({ count, slotIndex }) => Array<string>(count).fill(plan.uniquePaints[slotIndex]));
}

for (const rate of [{ num: 24000, den: 1001 }, { num: 25, den: 1 }, { num: 30000, den: 1001 }, { num: 30, den: 1 }, { num: 60, den: 1 }]) {
  test(`exact half-open frame clock at ${rate.num}/${rate.den}`, () => {
    const document = header + cue('0:00:06.90', '0:00:07.04', 'ខ្មែរ') + cue('0:00:07.04', '0:00:07.13', 'កម្ពុជា');
    const duration = 7203;
    const plan = planCaptionLayerTimeline(document, duration, rate);
    assert.equal(plan.frameCount, Math.ceil(duration * rate.num / (1000 * rate.den)));
    assert.equal(plan.uniquePaints[0], '');
    const frames = expand(plan);
    for (let n = 0; n < frames.length; n += 1) {
      const frame = BigInt(n) * BigInt(rate.den) * 1000n;
      const scale = BigInt(rate.num);
      const expected = frame < 6900n * scale || frame >= 7130n * scale
        ? '' : frame < 7040n * scale ? '0|Default,,0,0,0,,ខ្មែរ' : '0|Default,,0,0,0,,កម្ពុជា';
      assert.equal(frames[n], expected, `frame ${n}`);
    }
    if (rate.num === 30) {
      assert.equal(frames[206], '');
      assert.equal(frames[207], '0|Default,,0,0,0,,ខ្មែរ');
    }
  });
}

test('only visited paints become slots, and exact line order and text matter', () => {
  const plan = planCaptionLayerTimeline(header
    + cue('0:00:00.00', '0:00:00.04', 'A|B')
    + cue('0:00:00.01', '0:00:00.02', 'Between frames')
    + cue('0:00:00.04', '0:00:00.08', 'A|B')
    + cue('0:00:00.08', '0:00:00.12', 'A|B ')
    + cue('0:00:00.08', '0:00:00.12', 'Second layer', 1)
    + cue('0:00:00.12', '0:00:00.16', 'Second layer', 1)
    + cue('0:00:00.12', '0:00:00.16', 'A|B ')
    + cue('0:00:00.16', '0:00:00.20', 'A|B'), 200, { num: 25, den: 1 });
  assert.deepEqual(plan.uniquePaints, [
    '0|Default,,0,0,0,,A|B',
    '0|Default,,0,0,0,,A|B \n1|Default,,0,0,0,,Second layer',
    '1|Default,,0,0,0,,Second layer\n0|Default,,0,0,0,,A|B ',
  ]);
  assert.deepEqual(expand(plan), [0, 0, 1, 2, 0].map((slot) => plan.uniquePaints[slot]));
  assert.deepEqual(plan.runs, [{ slotIndex: 0, count: 2 }, { slotIndex: 1, count: 1 }, { slotIndex: 2, count: 1 }, { slotIndex: 0, count: 1 }]);
});

test('compact ASS keeps the exact header and multiline paint and formats slots beyond 10 hours', () => {
  const paint = '0|Background,,0,0,0,,X|Y\n1|Default,,0,0,0,,ខ្មែរ';
  const slots = new Array<string>(36_003).fill('');
  slots[1] = paint;
  slots[36_001] = paint;
  const plan = planCaptionLayerTimeline(header + cue('10:00:00.00', '10:00:00.04', 'ខ្មែរ'), 36_000_040, { num: 25, den: 1 });
  assert.equal(plan.header, header);
  assert.deepEqual(plan.runs, [{ slotIndex: 0, count: 900_000 }, { slotIndex: 1, count: 1 }]);
  assert.equal(buildCompactCaptionLayerAss(plan.header, slots, 1, 36_002), header
    + 'Dialogue: 0,0:00:00.00,0:00:01.00,Background,,0,0,0,,X|Y\n'
    + 'Dialogue: 1,0:00:00.00,0:00:01.00,Default,,0,0,0,,ខ្មែរ\n'
    + 'Dialogue: 0,10:00:00.00,10:00:01.00,Background,,0,0,0,,X|Y\n'
    + 'Dialogue: 1,10:00:00.00,10:00:01.00,Default,,0,0,0,,ខ្មែរ\n');
  assert.equal(buildCompactCaptionLayerAss(header, slots, 0, 1), header);
});

test('planner fails closed above 200,000 used paints', () => {
  const time = (n: number) => `${Math.floor(n / 3600)}:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.00`;
  const document = header + Array.from({ length: 200_001 }, (_, n) => cue(time(n), time(n + 1), String(n))).join('');
  assert.throws(() => planCaptionLayerTimeline(document, 200_001_000, { num: 25, den: 1 }), /200,000/);
});

test('standard rates, nominal precedence, clamping, frame count and track timescale', () => {
  for (const rate of CAPTION_LAYER_STANDARD_RATES) {
    const fps = rate.num / rate.den;
    assert.deepEqual(snapCaptionLayerFrameRate(fps, 59), rate);
    assert.deepEqual(snapCaptionLayerFrameRate(0, fps), rate);
    const { timescale, sampleDelta } = captionLayerTimescale(rate);
    assert.equal(timescale * rate.den, sampleDelta * rate.num);
    assert.equal(sampleDelta, rate.den === 1001 ? 1001 : 1000);
    assert.equal(captionLayerFrameCount(1001, rate), Math.ceil(1001 * fps / 1000));
  }
  assert.deepEqual(snapCaptionLayerFrameRate(27, 0.5), { num: 24000, den: 1001 });
  assert.deepEqual(snapCaptionLayerFrameRate(0, 120), { num: 60, den: 1 });
  assert.deepEqual(snapCaptionLayerFrameRate(Number.NaN, 0), { num: 30, den: 1 });
});

function box(type: string, data: Buffer, extended = false) {
  const header = Buffer.alloc(extended ? 16 : 8);
  header.writeUInt32BE(extended ? 1 : header.length + data.length);
  header.write(type, 4, 'ascii');
  if (extended) header.writeBigUInt64BE(BigInt(header.length + data.length), 8);
  return Buffer.concat([header, data]);
}

function pngEntry({ width = 321, height = 181, depth = 24, type = 'png ' } = {}) {
  const fields = Buffer.alloc(78);
  fields.writeUInt16BE(width, 24);
  fields.writeUInt16BE(height, 26);
  fields.writeUInt16BE(depth, 74);
  return box(type, fields);
}

function sampleDescription(entries: readonly Buffer[], count = entries.length) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(count, 4);
  return box('stsd', Buffer.concat([header, ...entries]));
}

function movie(description: Buffer, extended = false) {
  let tree = description;
  for (const type of ['stbl', 'minf', 'mdia', 'trak', 'moov']) tree = box(type, tree, extended);
  // The first depth field is intentionally inside mdat.
  return Buffer.concat([box('mdat', sampleDescription([pngEntry()]), extended), tree]);
}

test('depth patch follows extended atom sizes, preserves mdat, and is idempotent', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-caption-layer-atoms-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'layer.mov');
  const source = movie(sampleDescription([pngEntry()]), true);
  const expected = movie(sampleDescription([pngEntry({ depth: 32 })]), true);
  await fs.writeFile(file, source);
  await patchMovPngDepth24To32(file, 321, 181);
  assert.deepEqual(await fs.readFile(file), expected);
  await patchMovPngDepth24To32(file, 321, 181);
  assert.deepEqual(await fs.readFile(file), expected);
});

test('invalid atom bounds, track structure, format, dimensions and depth leave the file intact', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-caption-layer-atoms-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'invalid.mov');
  const valid = movie(sampleDescription([pngEntry()]));
  const tooLarge = Buffer.from(valid);
  tooLarge.writeUInt32BE(0xffffffff);
  for (const bytes of [
    valid.subarray(0, valid.length - 1),
    tooLarge,
    box('mdat', valid),
    movie(sampleDescription([pngEntry(), pngEntry()])),
    movie(sampleDescription([pngEntry()], 2)),
    movie(sampleDescription([pngEntry({ type: 'jpeg' })])),
    movie(sampleDescription([pngEntry({ width: 320 })])),
    movie(sampleDescription([pngEntry({ height: 180 })])),
    movie(sampleDescription([pngEntry({ depth: 16 })])),
  ]) {
    await fs.writeFile(file, bytes);
    await assert.rejects(patchMovPngDepth24To32(file, 321, 181), /MOV verification failed/);
    assert.deepEqual(await fs.readFile(file), bytes);
  }
});
