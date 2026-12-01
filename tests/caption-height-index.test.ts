import assert from 'node:assert/strict';
import test from 'node:test';
import { CaptionHeightIndex, remapCaptionTop } from '../apps/web/src/components/caption-height-index.js';

const rows = (...ids: string[]) => ids.map(id => ({ id }));
const heights = new Map([['one', 76], ['two', 124.625], ['three', 180]]);
test('empty and singleton lists clamp offsets and ignore invalid measurements', () => {
  const empty = new CaptionHeightIndex([], heights);
  assert.equal(empty.rowAt(42), -1);
  assert.deepEqual(empty.window(0, 800, [], null), []);
  const one = new CaptionHeightIndex(rows('one'), heights);
  assert.equal(one.offset(1), 76);
  assert.equal(one.rowAt(-1), 0); assert.equal(one.rowAt(76), 0);
  for (const value of [0, -1, NaN, Infinity]) assert.equal(one.measure(0, value), 0);
  assert.equal(one.offset(999), 76);
});
test('fractional variable heights and repeated updates agree with an independent prefix scan', () => {
  const cues = Array.from({ length: 5000 }, (_, i) => ({ id: String(i) }));
  const index = new CaptionHeightIndex(cues, heights);
  const expected = cues.map(() => 100);
  for (let step = 0; step < 1600; step++) {
    const i = (step * 1171) % cues.length;
    const height = 70 + (step % 31) * 4.625;
    assert.equal(index.measure(i, height), height - expected[i]);
    expected[i] = height;
  }
  let top = 0;
  expected.forEach((h, i) => {
    assert.equal(index.offset(i), top);
    assert.equal(index.rowAt(top), i);
    assert.equal(index.rowAt(top + h - 0.001), i);
    top += h;
  });
  assert.equal(index.offset(cues.length), top);
});

test('prefix boundaries stay finite for invalid cached heights and non-integer positions', () => {
  for (const size of [1, 2, 3, 4, 7, 8, 9, 16, 17]) {
    const cues = Array.from({ length: size }, (_, i) => ({ id: String(i) }));
    const invalid = new Map(cues.map(({ id }, i) => [id, [NaN, -Infinity, 0, -1][i % 4]]));
    const index = new CaptionHeightIndex(cues, invalid, Infinity);
    for (const i of [NaN, Infinity, 0.5, -1, size]) assert.equal(index.measure(i, 90), 0);
    assert.equal(index.offset(NaN), 0);
    for (let i = 0; i <= size; i++) {
      assert.equal(index.offset(i + 0.5), i * 100);
      assert.equal(index.rowAt(i * 100), Math.min(i, size - 1));
    }
    assert.equal(index.rowAt(Infinity), size - 1);
    assert.equal(index.rowAt(-Infinity), 0);
  }
});
test('a distant destination, menu, review target and both Tab neighbors coexist with the contiguous viewport', () => {
  const index = new CaptionHeightIndex(Array.from({ length: 5000 }, (_, i) => ({ id: String(i) })), heights);
  const mounted = index.window(40000, 700, ['1', '4499', '2700', '4499', 'removed'], index.rowKey(3200));
  assert.ok(mounted.length < 32);
  for (const i of [1, 400, 406, 4499, 2700, 3199, 3200, 3201]) assert.ok(mounted.includes(i));
  assert.deepEqual(mounted, [...new Set(mounted)].sort((a,b) => a-b));
});

test('decimal prefix offsets belong to the following row even after fractional remeasurement', () => {
  const index = new CaptionHeightIndex(Array.from({ length: 500 }, (_, i) => ({ id: String(i) })), heights, 100.1);
  for (let i = 0; i < index.ids.length; i += 3) index.measure(i, 79.35);
  for (let i = 0; i < index.ids.length; i++) {
    const boundary = index.offset(i);
    assert.equal(index.rowAt(boundary), i);
    if (i) assert.equal(index.rowAt(boundary - 0.000001), i - 1);
  }
});
test('filtering, inserting, splitting and merging preserve surviving measured heights and viewport offsets', () => {
  const before = new CaptionHeightIndex(rows('one','two','three'), heights);
  for (const ids of [['new','one','two','three'], ['two','three'], ['one','a','b','three'], ['merged','three']]) {
    const after = new CaptionHeightIndex(rows(...ids), before);
    const top = before.offset(1) + 12;
    const anchor = ids.includes('two') ? 'two' : 'three';
    const relative = before.offset(before.position(anchor)!) - top;
    const next = remapCaptionTop(before, after, top);
    assert.equal(after.offset(after.position(anchor)!) - next, relative);
    assert.equal(after.get('three'), 180);
  }
});

test('legacy repeated IDs retain independent measured heights, focus neighbors and structural anchors', () => {
  const cues = Array.from({ length: 5000 }, (_, i) => ({ id: i % 2000 === 0 ? '0:duplicate' : String(i) }));
  const index = new CaptionHeightIndex(cues, heights);
  assert.equal(index.position('0:duplicate'), 0);
  index.measure(0, 85);
  index.measure(4000, 157.5);
  const key = index.rowKey(4000);
  assert.equal(index.rowPosition(key), 4000);
  const window = index.window(0, 700, [], key);
  assert.ok(window.includes(3999) && window.includes(4000) && window.includes(4001) && window.length < 32);
  const after = new CaptionHeightIndex([{ id: 'inserted' }, ...cues], index);
  assert.equal(after.rowKey(4001), key);
  assert.equal(after.offset(4002) - after.offset(4001), 157.5);
  assert.equal(remapCaptionTop(index, after, index.offset(4000) + 9), after.offset(4001) + 9);
});
