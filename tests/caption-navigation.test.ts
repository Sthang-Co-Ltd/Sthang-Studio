import test from 'node:test';
import assert from 'node:assert/strict';
import { captionNavigationTimeMs, normalizeMediaTimeMs } from '../apps/web/src/caption-navigation.js';

test('go to caption lands inside both the saved and rendered cue, including row 52', () => {
  for (const [startMs, endMs, expected] of [[45906, 46726, 45911], [1200, 2000, 1200],
    [2340, 3000, 2340], [45904, 46726, 45904], [106, 114, 106], [106, 115, 111]]) {
    assert.equal(captionNavigationTimeMs({ text: 'caption', startMs, endMs }), expected);
  }
  const cue = { text: 'caption', startMs: 106, endMs: 125 };
  assert.equal(captionNavigationTimeMs(cue, 110.5), 110.25);
  assert.equal(captionNavigationTimeMs(cue, 102), 102);
  assert.equal(captionNavigationTimeMs({ ...cue, text: '  ' }), 106);
  assert.equal(captionNavigationTimeMs({ ...cue, startMs: -20 }), 0);
});

test('media seconds resolve exact millisecond boundaries and retain submillisecond precision', () => {
  for (const [seconds, ms] of [[0.29, 290], [0.57, 570], [1.14, 1140], [1.234567, 1234.567]]) {
    assert.equal(normalizeMediaTimeMs(seconds), ms);
  }
});
