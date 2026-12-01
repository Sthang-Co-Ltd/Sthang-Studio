import { normalizeForMatch, type TextToken } from './tokenizer.js';
import { createAlignmentScorer } from './alignment-spelling.js';
import type { TimingWord } from './timing-types.js';

interface MatchGroup {
  gStart: number;
  gLen: number;
  sStart: number;
  sLen: number;
  score: number;
}

/**
 * Sequence alignment with 1..3 token merges on either side. A single directly
 * forced-aligned KFA orthographic span may represent up to eight displayed words
 * because Khmer ICU word breaks can differ from KFA's phonemizer. Permit that
 * wider match ONLY when all of the display tokens together exactly normalize to
 * the one measured KFA word. The resulting internal word times remain estimated,
 * never directly acoustic. All ordinary/fuzzy/ASR matches retain the prior bounds.
 */
export function alignSequences(
  display: TextToken[], words: TimingWord[], equivalents: Map<string, string>, directKfaEvidence: boolean,
): MatchGroup[] {
  if (!display.length || !words.length) return [];
  const gemini = display.map(token => token.normalized);
  const timing = words.map(word => normalizeForMatch(word.text));
  // Every gap and merge costs strictly more than zero. A zero-cost diagonal
  // is therefore the unique optimum, including with vocabulary aliases.
  const canonical = (word: string) => word && (equivalents.get(word) || word);
  if (gemini.length === timing.length && gemini.every((word, i) => word && timing[i] && canonical(word) === canonical(timing[i]))) {
    return gemini.map((_, i) => ({ gStart: i, gLen: 1, sStart: i, sLen: 1, score: 1 }));
  }

  const maxRadius = Math.max(gemini.length, timing.length);
  const trialRadius = Math.min(maxRadius, Math.max(2, Math.abs(gemini.length - timing.length)));
  const displayGroups = joinedGroups(gemini, directKfaEvidence ? 8 : 3, canonical);
  const timingGroups = joinedGroups(timing, 3, canonical);
  const scoreSpelling = createAlignmentScorer();
  function search(radius: number, ceiling: number) {
    return alignBand(displayGroups, timingGroups, words, scoreSpelling, directKfaEvidence, radius, ceiling);
  }
  if (trialRadius * 2 >= maxRadius) return search(maxRadius, Infinity).trace();
  const trial = search(trialRadius, Infinity);
  if (trial.score < trial.escapeCost) return trial.trace();

  // A merge moves the offset by |gl-sl| <= gl+sl-2 and charges 0.34
  // per grouping unit. A gap moves it by one and costs at least 0.68.
  // Round the lower bound down to the exactly representable 0.25.
  // A path visiting offset d must move at least 2*|d| - |n-m| units
  // before it finishes. Even tied optima fit inside this second band.
  // The trial is a complete path, so prefixes above its cost can be discarded.
  const radius = Math.min(maxRadius, Math.ceil((trial.score * 4 + Math.abs(gemini.length - timing.length)) / 2));
  return search(radius, trial.score).trace();
}

function joinedGroups(words: string[], limit: number, canonical: (word: string) => string) {
  return words.map((_, start) => {
    let joined = '';
    const groups: string[] = [];
    for (let i = start; i < words.length && groups.length < limit; i++) {
      joined += words[i];
      groups.push(canonical(joined));
    }
    return groups;
  });
}

function alignBand(
  display: string[][], timing: string[][], timingWords: TimingWord[], scoreSpelling: (left: string, right: string) => number,
  directKfaEvidence: boolean, radius: number, ceiling: number,
) {
  const n = display.length, m = timing.length;
  const width = Math.min(m + 1, 2 * radius + 1);
  const size = (n + 1) * width;
  // No transition advances more than eight display tokens. Retain only the
  // live cost rows; backtracking needs just one byte per visited cell.
  const rows = Math.min(n + 1, directKfaEvidence ? 9 : 4);
  const costs = new Float64Array(rows * width);
  costs.fill(Number.POSITIVE_INFINITY);
  const back = new Uint8Array(size);
  costs[0] = 0;

  const idx = (i: number, j: number) => i * width + j - Math.max(0, i - radius);
  const costIndex = (i: number, j: number) => (i % rows) * width + j - Math.max(0, i - radius);
  let escapeCost = Infinity;
  const relax = (ni: number, nj: number, cost: number, code: number) => {
    if (cost > ceiling) return;
    if (Math.abs(ni - nj) > radius) {
      escapeCost = Math.min(escapeCost, cost);
      return;
    }
    const k = costIndex(ni, nj);
    if (cost < costs[k]) {
      costs[k] = cost;
      back[idx(ni, nj)] = code;
    }
  };

  for (let i = 0; i <= n; i++) {
    for (let j = Math.max(0, i - radius); j <= Math.min(m, i + radius); j++) {
      const current = costs[costIndex(i, j)];
      if (!Number.isFinite(current)) continue;
      if (i < n) relax(i + 1, j, current + 0.74, 1); // Gemini token absent from STT.
      if (j < m) relax(i, j + 1, current + 0.68, 2); // Extra/misrecognized STT token.

      for (let gl = 1; gl <= (directKfaEvidence ? 8 : 3) && i + gl <= n; gl++) {
        const ga = display[i][gl - 1];
        for (let sl = 1; sl <= 3 && j + sl <= m; sl++) {
          // One directly measured KFA word may map to several display words,
          // but only when their combined spelling really equals that acoustic
          // word. A fuzzy grouping can swallow a genuinely missing display
          // word into its neighbor (e.g. "hellos" -> "hello missing") and
          // manufacture an apparently anchored estimate instead of leaving
          // that word interpolated. Longer groups are KFA-only and exact-only.
          if (directKfaEvidence && gl > 1 && sl === 1
            && (!ga || ga !== timing[j][0])) continue;
          if (gl > 3 && (sl !== 1 || timingWords[j].derived)) continue;
          const sb = timing[j][sl - 1];
          const sim = ga && sb ? scoreSpelling(ga, sb) : 0;
          // Merges are allowed for Khmer tokenizer-boundary differences, but they carry a
          // meaningful cost so a truly missing Gemini/STT token is left for interpolation
          // instead of being silently swallowed into a neighboring anchor.
          const groupingPenalty = (gl + sl - 2) * 0.34;
          const mismatchCost = 1 - sim;
          // Very weak matches should usually lose to gaps instead of forcing nonsense anchors.
          const weakPenalty = sim < 0.28 ? 0.55 : 0;
          const code = 16 + gl * 4 + sl;
          relax(i + gl, j + sl, current + mismatchCost + groupingPenalty + weakPenalty, code);
        }
      }
    }
    if (i < n) costs.fill(Infinity, (i % rows) * width, (i % rows + 1) * width);
  }

  // All transition costs are nonnegative. A better or tied path that left
  // this band must have paid at least escapeCost at its first exit.
  return { score: costs[costIndex(n, m)], escapeCost, trace };

  function trace() {
    const groups: MatchGroup[] = [];
    let i = n;
    let j = m;
    while (i > 0 || j > 0) {
      const code = back[idx(i, j)];
      if (code === 1) { i--; continue; }
      if (code === 2) { j--; continue; }
      if (code >= 16) {
        const x = code - 16;
        const gl = Math.floor(x / 4);
        const sl = x % 4;
        if (!gl || !sl) break;
        const gs = i - gl;
        const ss = j - sl;
        const ga = display[gs][gl - 1];
        const sb = timing[ss][sl - 1];
        const score = ga && sb ? scoreSpelling(ga, sb) : 0;
        // Don't treat very poor forced matches as anchors; interpolation is safer.
        if (score >= 0.34) groups.push({ gStart: gs, gLen: gl, sStart: ss, sLen: sl, score });
        i = gs;
        j = ss;
        continue;
      }
      // Defensive fallback if a malformed backpointer somehow occurs.
      if (i > 0) i--; else if (j > 0) j--;
    }
    return groups.reverse();
  }
}
