import { nanoid } from 'nanoid';
import type { TimedToken, TimingDiagnostics } from '@kcs/shared';
import type { TimingResult, TimingWord } from './timing-types.js';
import { normalizeForMatch, normalizeKhmerTokenSpacing, tokenizeText } from './tokenizer.js';
import { alignSequences } from './sequence-alignment.js';
import type { VocabularyEntry } from './vocabulary.js';

interface MeasuredSplitAnchor {
  tokenStart: number;
  tokenCount: number;
  startMs: number;
  endMs: number;
}

type Assigned = Omit<TimedToken, 'id' | 'text' | 'spaceBefore'> | undefined;

const EXACT_LEXICAL_SCORE = 1 - 1e-9;
export const MAX_DIRECT_UNION_GAP_MS = 150;
const MAX_DIRECT_UNION_OVERLAP_MS = 60;

function buildEquivalenceMap(entries: VocabularyEntry[] | undefined) {
  const map = new Map<string, string>();
  for (const entry of entries || []) {
    const canonical = normalizeForMatch(entry.canonical);
    if (!canonical) continue;
    map.set(canonical, canonical);
    for (const alias of entry.aliases) {
      const normalized = normalizeForMatch(alias);
      if (normalized) map.set(normalized, canonical);
    }
  }
  return map;
}

function splitRange(startMs: number, endMs: number, weights: number[]) {
  const span = Math.max(weights.length * 35, endMs - startMs);
  const total = weights.reduce((a, b) => a + Math.max(1, b), 0);
  let cursor = startMs;
  return weights.map((w, index) => {
    const end = index === weights.length - 1
      ? endMs
      : Math.round(cursor + span * Math.max(1, w) / total);
    const range = { startMs: cursor, endMs: Math.max(cursor + 35, end) };
    cursor = range.endMs;
    return range;
  });
}

function directUnionHasPlausibleContinuity(words: TimingWord[]) {
  for (let index = 1; index < words.length; index += 1) {
    const gap = words[index].startMs - words[index - 1].endMs;
    if (gap > MAX_DIRECT_UNION_GAP_MS || gap < -MAX_DIRECT_UNION_OVERLAP_MS) return false;
  }
  return true;
}

function median(values: number[]) {
  if (!values.length) return 220;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function interpolateMissing(assigned: Assigned[], tokenLengths: number[], audioDurationMs: number) {
  const observedPerUnit: number[] = [];
  assigned.forEach((a, i) => {
    if (a) observedPerUnit.push(Math.max(35, a.endMs - a.startMs) / Math.max(1, tokenLengths[i]));
  });
  const msPerUnit = Math.min(300, Math.max(35, median(observedPerUnit)));

  let i = 0;
  while (i < assigned.length) {
    if (assigned[i]) { i++; continue; }
    const start = i;
    while (i < assigned.length && !assigned[i]) i++;
    const end = i - 1;
    const prev = start > 0 ? assigned[start - 1] : undefined;
    const next = i < assigned.length ? assigned[i] : undefined;
    const weights = tokenLengths.slice(start, end + 1).map((x) => Math.max(1, x));
    const wanted = weights.reduce((a, b) => a + b, 0) * msPerUnit;

    let rangeStart: number;
    let rangeEnd: number;
    if (prev && next) {
      rangeStart = prev.endMs;
      rangeEnd = next.startMs;
      if (rangeEnd - rangeStart < weights.length * 35) {
        const center = (prev.endMs + next.startMs) / 2;
        rangeStart = Math.max(prev.startMs, Math.round(center - wanted / 2));
        rangeEnd = Math.min(next.endMs, Math.round(center + wanted / 2));
      }
    } else if (prev) {
      rangeStart = prev.endMs;
      rangeEnd = Math.min(audioDurationMs, Math.round(rangeStart + wanted));
    } else if (next) {
      rangeEnd = next.startMs;
      rangeStart = Math.max(0, Math.round(rangeEnd - wanted));
    } else {
      rangeStart = 0;
      rangeEnd = audioDurationMs;
    }
    if (rangeEnd <= rangeStart) rangeEnd = rangeStart + weights.length * 60;

    const ranges = splitRange(rangeStart, rangeEnd, weights);
    ranges.forEach((r, offset) => {
      assigned[start + offset] = {
        ...r,
        confidence: 0.35,
        alignmentScore: 0,
        timingSource: 'interpolated',
      };
    });
  }
}

export function alignGeminiToTiming(fullText: string, timing: TimingResult, audioDurationMs: number, vocabularyEntries?: VocabularyEntry[]) {
  const sttWords = timing.words;
  const sttTranscript = timing.transcript;
  const gemini = tokenizeText(fullText);
  if (!gemini.length) throw new Error('Gemini transcript could not be tokenized for timing alignment.');
  if (!sttWords.length) throw new Error('The timing engine returned no timing words.');

  const directKfaEvidence = timing.engine === 'kfa-local' && timing.directAlignment === true;
  const groups = alignSequences(gemini, sttWords, buildEquivalenceMap(vocabularyEntries), directKfaEvidence);
  const assigned: Assigned[] = Array(gemini.length).fill(undefined);
  const measuredSplitAnchors: MeasuredSplitAnchor[] = [];
  const unverifiedAsrEvidence = timing.directAlignment === false
    || timing.engine === 'faster-whisper-local'
    || (Boolean(timing.fallbackReason) && timing.directAlignment !== true);

  for (const group of groups) {
    const words = sttWords.slice(group.sStart, group.sStart + group.sLen);
    if (!words.length) continue;
    const startMs = words[0].startMs;
    const endMs = words[words.length - 1].endMs;
    const confidenceValues = words.map((w) => w.confidence).filter((x): x is number => typeof x === 'number');
    const sttConfidence = confidenceValues.length ? confidenceValues.reduce((a, b) => a + b, 0) / confidenceValues.length : undefined;
    const weights = gemini.slice(group.gStart, group.gStart + group.gLen).map((t) => Math.max(1, [...t.normalized].length));
    const ranges = splitRange(startMs, endMs, weights);
    const hasDerivedTiming = words.some((word) => word.derived);
    if (directKfaEvidence && group.gLen > 1 && group.sLen === 1 && !hasDerivedTiming
      && gemini.slice(group.gStart, group.gStart + group.gLen).map(token => token.normalized).join('') === normalizeForMatch(words[0].text)) {
      measuredSplitAnchors.push({ tokenStart: group.gStart, tokenCount: group.gLen, startMs, endMs });
    }
    const directAlignedUnion = directKfaEvidence
      && group.gLen === 1
      && group.sLen > 1
      && !hasDerivedTiming
      && group.score >= EXACT_LEXICAL_SCORE
      && directUnionHasPlausibleContinuity(words);
    const directKfaOneToOne = directKfaEvidence
      && group.gLen === 1
      && group.sLen === 1
      && !hasDerivedTiming
      && group.score >= EXACT_LEXICAL_SCORE;
    const legacyOneToOne = !directKfaEvidence
      && group.gLen === 1
      && group.sLen === 1
      && !hasDerivedTiming
      && !unverifiedAsrEvidence;
    ranges.forEach((range, offset) => {
      assigned[group.gStart + offset] = {
        ...range,
        // KFA's word.score is a forced-alignment path score, not a calibrated
        // recognition probability. Keep it in TimingResult for diagnostics/debugging,
        // but do not let caption readiness treat it as ASR confidence.
        confidence: directKfaEvidence ? undefined : sttConfidence,
        alignmentScore: group.score,
        timingSource: directAlignedUnion || directKfaOneToOne || legacyOneToOne ? 'stt' : 'stt-split',
      };
    });
  }

  interpolateMissing(assigned, gemini.map((t) => Math.max(1, [...t.normalized].length)), audioDurationMs);

  let tokens: TimedToken[] = gemini.map((token, index) => {
    const timing = assigned[index]!;
    return {
      id: nanoid(8),
      text: token.text,
      spaceBefore: token.spaceBefore,
      startMs: Math.max(0, Math.round(timing.startMs)),
      endMs: Math.min(audioDurationMs, Math.max(Math.round(timing.startMs) + 35, Math.round(timing.endMs))),
      confidence: timing.confidence,
      alignmentScore: timing.alignmentScore,
      timingSource: timing.timingSource,
    };
  });

  // Remove English-style word spacing from over-spaced Khmer runs while
  // retaining phrase boundaries that have a real acoustic pause.
  tokens = normalizeKhmerTokenSpacing(tokens);

  // Keep interpolated ranges monotonic without moving trusted STT anchors.
  for (let k = 1; k < tokens.length; k++) {
    const prev = tokens[k - 1];
    const cur = tokens[k];
    if (cur.startMs < prev.startMs && cur.timingSource === 'interpolated') cur.startMs = prev.startMs;
    if (cur.endMs <= cur.startMs) cur.endMs = Math.min(audioDurationMs, cur.startMs + 50);
  }

  const anchored = tokens.filter((t) => t.timingSource !== 'interpolated');
  const interpolated = tokens.length - anchored.length;
  const meanAlignment = anchored.length
    ? anchored.reduce((sum, t) => sum + (t.alignmentScore ?? 0), 0) / anchored.length
    : 0;
  // Advisory candidate ranking must count timing derived from unverified ASR
  // or proportional token splits as uncertain, even when the lexical match is
  // exact and the ASR's word probability is high. One token counts only once.
  const lowConfidence = tokens.filter((t) =>
    t.timingSource === 'interpolated'
    || t.timingSource === 'stt-split'
    || (t.alignmentScore ?? 0) < 0.55
    || (typeof t.confidence === 'number' && t.confidence < 0.5)).length;
  const coverage = anchored.length / tokens.length;

  if (coverage < 0.22) {
    throw new Error(`Timing alignment was too weak (${Math.round(coverage * 100)}% anchored). The local timing transcript and Gemini disagreed too much on this audio; no misleading SRT was generated.`);
  }

  const diagnostics: TimingDiagnostics = {
    engine: timing.engine,
    provider: timing.provider,
    model: timing.model,
    location: timing.location,
    device: timing.device,
    computeType: timing.computeType,
    sttTranscript,
    audioDurationMs,
    totalTokens: tokens.length,
    anchoredTokens: anchored.length,
    interpolatedTokens: interpolated,
    lowConfidenceTokens: lowConfidence,
    alignmentCoverage: coverage,
    meanAlignmentScore: meanAlignment,
    directAlignment: timing.directAlignment,
    fallbackReason: timing.fallbackReason,
  };

  return { tokens, diagnostics, measuredSplitAnchors };
}
