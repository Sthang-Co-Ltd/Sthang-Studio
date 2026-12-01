import { endsWithKhmerWord, segmentKhmerWords } from '@kcs/shared';

export interface TextToken {
  text: string;
  spaceBefore: boolean;
  normalized: string;
}

const PUNCT = /^[\p{P}\p{S}។៕…]+$/u;
const KHMER_WORD_START = /^[\u1780-\u17D3\u17DD]/u;
const STRONG_END = /[។៕៘៙៚!?…]["'»”’\)\]\}]*$/u;
const KHMER_INTERNAL_SPACE = /([\u1780-\u17D3\u17DD])[\t \u00A0]+(?=[\u1780-\u17D3\u17DD])/gu;
const SPACE_BEFORE_PUNCT = /\s+([,.;:!?%…។៕៘៙៚\)\]\}»”’])/gu;
const SPACE_AFTER_OPEN = /([\(\[\{«“‘])\s+/gu;
const KHMER_DIGITS: Record<string, string> = {
  '០':'0','១':'1','២':'2','៣':'3','៤':'4','៥':'5','៦':'6','៧':'7','៨':'8','៩':'9'
};

// KFA's normalizer orders syllable components by position. Coeng plus its
// consonant is a single component. Preserve order within each category.
function khmerComponentOrder(part: string) {
  const code = part.charCodeAt(0);
  if (code === 0x17cc) return 0; // robat
  if (code === 0x17d2) return 1; // subscript
  if (code === 0x17c9 || code === 0x17ca) return 2; // register shifter
  if (code >= 0x17be && code <= 0x17c5) return 3; // pre-base vowel
  if (code >= 0x17bb && code <= 0x17bd) return 4; // below
  if (code >= 0x17b7 && code <= 0x17ba) return 5; // above
  if (code === 0x17b6) return 6; // post-base vowel
  return code === 0x17c7 || code === 0x17c8 ? 8 : 7; // syllable signs
}

/** Orthographic equivalences used by KFA's pinned Khmer normalizer. Apply to
 * matching keys only, leaving the caption's wording and offsets untouched. */
export function normalizeAlignmentSpelling(value: string) {
  const key = value.normalize('NFC').toLocaleLowerCase('en')
    .replace(/[០-៩]/g, (digit) => KHMER_DIGITS[digit])
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  if (!/[\u1780-\u17dd]/u.test(key)) return key;
  return key
    .replaceAll('ឲ', 'ឱ').replaceAll('ឣ', 'អ').replaceAll('ឤ', 'អា')
    .replaceAll('\u17dd', '\u17d1').replaceAll('\u17d3', '\u17c6')
    .replace(/([\u1780-\u17a2\u17a5-\u17b3])((?:្[\u1780-\u17a2\u17a5-\u17b3]|[\u17b6-\u17d1\u17d3\u17dd]){2,})/gu,
      (_, base: string, marks: string) => base + marks.match(/្[\u1780-\u17a2\u17a5-\u17b3]|./gu)!
        .sort((a, b) => khmerComponentOrder(a) - khmerComponentOrder(b)).join(''))
    .replaceAll('្ដ', '្ត').replace(/្រ(្[\u1780-\u17a2])/gu, '$1្រ')
    .replace(/\u17c1([\u17bb-\u17bd]?)\u17b8/gu, '\u17be$1')
    .replace(/\u17c1([\u17bb-\u17bd]?)\u17b6/gu, '\u17c4$1')
    .replaceAll('\u17be\u17bb', '\u17bb\u17be')
    .replaceAll('\u17bb\u17d0', '\u17c9\u17d0').replaceAll('\u17c9\u17c6', '\u17bb\u17c6');
}

export function normalizeForMatch(value: string) {
  return normalizeAlignmentSpelling(value).replace(/[\p{P}\p{S}\s]/gu, '');
}

export function tokenizeText(text: string): TextToken[] {
  const clean = text.normalize('NFC').trim();
  if (!clean) return [];
  const segments = segmentKhmerWords(clean);
  const out: Array<TextToken & { endIndex: number }> = [];
  let prefixStart: number | undefined;

  for (const seg of segments) {
    const value = seg.segment;
    if (!value || /^[\s\p{Cf}]+$/u.test(value)) continue;
    const previous = out.at(-1);
    if (!seg.isWordLike && PUNCT.test(value)) {
      if (!previous || prefixStart !== undefined || (seg.index > previous.endIndex && /^[\p{Ps}\p{Pi}\p{Sc}+\-−"'“‘]/u.test(value))) {
        prefixStart ??= seg.index;
      } else {
        previous.text += value;
        previous.endIndex = seg.index + value.length;
      }
      continue;
    }
    const start = prefixStart ?? seg.index;
    const normalized = normalizeForMatch(value);
    if (!normalized) continue;
    out.push({
      text: clean.slice(start, seg.index + value.length),
      normalized,
      spaceBefore: Boolean(previous && /\s/u.test(clean.slice(previous.endIndex, start))),
      endIndex: seg.index + value.length,
    });
    prefixStart = undefined;
  }
  if (prefixStart !== undefined && out.length) {
    const last = out[out.length - 1];
    last.text += clean.slice(last.endIndex);
  }
  return out.map(({ endIndex: _endIndex, ...x }) => x);
}

interface JoinableToken {
  text: string;
  spaceBefore?: boolean;
  startMs?: number;
  endMs?: number;
}

function isKhmerBoundary(left: JoinableToken, right: JoinableToken) {
  return endsWithKhmerWord(left.text) && KHMER_WORD_START.test(right.text);
}

/**
 * Gemini sometimes inserts a space between nearly every Khmer lexical token.
 * Khmer normally uses spaces for phrase-level separation rather than English-style
 * word separation. Detect over-spaced Khmer runs and keep only acoustically meaningful
 * boundaries (or punctuation boundaries). Latin words, numbers and mixed-script terms
 * retain their original spaces.
 */
export function normalizeKhmerTokenSpacing<T extends JoinableToken>(tokens: T[]): T[] {
  const out = tokens.map((token) => ({ ...token })) as T[];
  let runStart = 0;

  while (runStart < out.length) {
    let runEnd = runStart;
    while (runEnd + 1 < out.length && isKhmerBoundary(out[runEnd], out[runEnd + 1])) runEnd += 1;

    const pairCount = runEnd - runStart;
    if (pairCount >= 2) {
      let spacedPairs = 0;
      for (let i = runStart + 1; i <= runEnd; i += 1) {
        if (out[i].spaceBefore) spacedPairs += 1;
      }
      const looksWordSpaced = spacedPairs / pairCount >= 0.5;
      if (looksWordSpaced) {
        for (let i = runStart + 1; i <= runEnd; i += 1) {
          if (!out[i].spaceBefore) continue;
          const previous = out[i - 1];
          const current = out[i];
          const hasTiming = Number.isFinite(previous.endMs) && Number.isFinite(current.startMs);
          const pauseMs = hasTiming ? Math.max(0, Number(current.startMs) - Number(previous.endMs)) : 0;
          // A short pause threshold keeps genuine Khmer phrase spacing while removing
          // artificial word-by-word spaces introduced by transcription/tokenization.
          current.spaceBefore = STRONG_END.test(previous.text) || pauseMs >= 210;
        }
      }
    }

    runStart = Math.max(runStart + 1, runEnd + 1);
  }

  return out;
}

/** Explicit cleanup for already-generated/manual caption strings. */
export function normalizeKhmerDisplayText(text: string) {
  return text
    .normalize('NFC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(KHMER_INTERNAL_SPACE, '$1')
    .replace(SPACE_BEFORE_PUNCT, '$1')
    .replace(SPACE_AFTER_OPEN, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function joinTokens(tokens: Array<JoinableToken>) {
  const normalized = normalizeKhmerTokenSpacing(tokens);
  return normalized.map((token, i) => `${i > 0 && token.spaceBefore ? ' ' : ''}${token.text}`).join('').trim();
}

export function levenshteinSimilarity(a: string, b: string) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const aa = [...a];
  const bb = [...b];
  const prev = Array.from({ length: bb.length + 1 }, (_, i) => i);
  for (let i = 1; i <= aa.length; i++) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= bb.length; j++) {
      const above = prev[j];
      const cost = aa[i - 1] === bb[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return 1 - prev[bb.length] / Math.max(aa.length, bb.length);
}
