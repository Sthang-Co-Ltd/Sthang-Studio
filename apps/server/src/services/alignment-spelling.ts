import { levenshteinSimilarity } from './tokenizer.js';

/** Myers' bit-vector edit distance for a pattern that fits in one JS word.
 * Each bit is a Unicode code point, matching the scalar Levenshtein scorer. */
function shortPattern(text: string) {
  const characters = Array.from(text);
  if (characters.length > 32) return null;
  const masks = new Map<string, number>();
  characters.forEach((character, i) => masks.set(character, (masks.get(character) ?? 0) | (1 << i)));
  return { masks, length: characters.length, last: 1 << (characters.length - 1) };
}

export function createAlignmentScorer() {
  const patterns = new Map<string, ReturnType<typeof shortPattern>>();
  return (left: string, right: string) => {
    if (left === right) return 1;
    if (!left || !right) return 0;
    let pattern = patterns.get(left);
    if (pattern === undefined) {
      pattern = shortPattern(left);
      patterns.set(left, pattern);
    }
    if (!pattern) return levenshteinSimilarity(left, right);

    let positive = ~0, negative = 0;
    let distance = pattern.length, length = 0;
    for (const character of right) {
      const equal = pattern.masks.get(character) ?? 0;
      const vertical = equal | negative;
      const horizontal = (((equal & positive) + positive) ^ positive) | equal;
      let plus = negative | ~(horizontal | positive);
      let minus = positive & horizontal;
      if (plus & pattern.last) distance++;
      else if (minus & pattern.last) distance--;
      plus = (plus << 1) | 1;
      minus <<= 1;
      positive = minus | ~(vertical | plus);
      negative = plus & vertical;
      length++;
    }
    return 1 - distance / Math.max(pattern.length, length);
  };
}
