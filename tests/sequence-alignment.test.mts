import assert from 'node:assert/strict';
import test from 'node:test';
import { createAlignmentScorer } from '../apps/server/src/services/alignment-spelling.js';
import { alignSequences } from '../apps/server/src/services/sequence-alignment.js';
import { levenshteinSimilarity, normalizeForMatch } from '../apps/server/src/services/tokenizer.js';
import type { TimingWord } from '../apps/server/src/services/timing-types.js';

// Small dense oracle. Enumerate *incoming* transitions, in predecessor
// row/column order, to check the original strict-less-than tie break.
function exhaustive(display: string[], words: TimingWord[], direct: boolean, aliases: Map<string, string>) {
  const measured = words.map(word => normalizeForMatch(word.text));
  const canonical = (s: string) => s && (aliases.get(s) || s);
  const width = measured.length + 1;
  const cells = Array.from({ length: (display.length + 1) * width }, () => ({ cost: Infinity, gl: 0, sl: 0, score: 0 }));
  cells[0].cost = 0;
  for (let i = 0; i <= display.length; i++) for (let j = 0; j <= measured.length; j++) {
    const cell = cells[i * width + j];
    for (let gl = Math.min(i, direct ? 8 : 3); gl >= 0; gl--) for (let sl = Math.min(j, 3); sl >= 0; sl--) {
      const prev = cells[(i - gl) * width + j - sl];
      let cost: number, score = 0;
      if (!gl || !sl) {
        if (gl + sl !== 1) continue;
        cost = prev.cost + (gl ? 0.74 : 0.68);
      } else {
        const a = canonical(display.slice(i - gl, i).join('')), b = canonical(measured.slice(j - sl, j).join(''));
        if (direct && gl > 1 && sl === 1 && (!a || a !== b)) continue;
        if (gl > 3 && (sl !== 1 || words[j - sl].derived)) continue;
        score = a && b ? levenshteinSimilarity(a, b) : 0;
        cost = prev.cost + (1 - score) + (gl + sl - 2) * 0.34 + (score < 0.28 ? 0.55 : 0);
      }
      if (cost < cell.cost) Object.assign(cell, { cost, gl, sl, score });
    }
  }
  const groups = [];
  for (let i = display.length, j = measured.length; i || j;) {
    const { gl, sl, score } = cells[i * width + j];
    assert.ok(gl || sl);
    i -= gl;
    j -= sl;
    if (score >= 0.34) groups.unshift({ gStart: i, gLen: gl, sStart: j, sLen: sl, score });
  }
  return groups;
}

test('short-pattern scoring equals Unicode code-point Levenshtein at both sides of the 32-bit boundary', () => {
  const score = createAlignmentScorer();
  const alphabet = Array.from('a🦦ខ្មែរZ');
  for (const m of [0, 1, 2, 13, 30, 31, 32, 33, 64]) for (let n = 0; n <= 70; n++) {
    const a = Array.from({ length: m }, (_, i) => alphabet[(i * 3 + n) % alphabet.length]).join('');
    const b = Array.from({ length: n }, (_, i) => alphabet[(i * 5 + m) % alphabet.length]).join('');
    assert.equal(score(a, b), levenshteinSimilarity(a, b));
  }
});

test('certified band, widening and cost-row reuse preserve dense paths and ties', () => {
  let seed = 9837;
  const random = (count: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % count;
  const alphabet = ['a', 'b', 'z', 'aa', 'ab', 'alias', 'ក', 'ន', '12'];
  const sequence = (n: number) => Array.from({ length: n }, () => alphabet[random(alphabet.length)]);
  const aliases = new Map([['alias', 'a'], ['', 'a'], ['b', '']]);
  function check(display: string[], timing: string[], direct: boolean) {
    const tokens = display.map(text => ({ text, normalized: text, spaceBefore: true }));
    const words = timing.map((text, i) => ({ text, startMs: i * 100, endMs: i * 100 + 95, derived: i % 7 === 4 }));
    assert.deepEqual(alignSequences(tokens, words, aliases, direct), exhaustive(display, words, direct, aliases));
  }
  for (const direct of [false, true]) {
    check([], [], direct);
    check(['a'], [], direct);
    check([], ['a'], direct);
    check(['a'], ['!'], direct);
    check(['alias', 'a', 'b'], ['a', 'alias', 'b'], direct);
    check(['ក្', 'ម', 'é', 'a'], ['ក្ម', 'e\u0301', '!', 'a'], direct);
    check(['alias', ...Array(12).fill('a')], [...Array(12).fill('a'), '!'], direct);
    check([...Array(7).fill('x'), ...alphabet, ...alphabet], [...alphabet, ...alphabet, ...Array(7).fill('x')], direct);
    check(Array(16).fill('a'), ['aaaaaaaa', 'aaaaaaaa'], direct);
    for (let i = 0; i < 100; i++) check(sequence(random(22)), sequence(random(24)), direct);
  }
});
