import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CaptionSegment, CaptionRenderState, QaProfileSettings } from '@kcs/shared';
import type { TimingResult, TimingWord } from '../apps/server/src/services/timing-types.js';
import type { VocabularyEntry } from '../apps/server/src/services/vocabulary.js';
import { alignGeminiToTiming } from '../apps/server/src/services/alignment.js';
import { settlePairWithPrimaryFollowup } from '../apps/server/src/services/pipeline-overlap.js';
import { analyzeCaptions, QA_PROFILES, type ReviewIssue } from '../apps/web/src/review.js';
import { captionPreviewLookahead } from '../apps/web/src/caption-preview-plan.js';

// Frozen output from the pre-Batch-4 source, not regenerated from the candidate.
const golden = JSON.parse(readFileSync('tests/fixtures/performance-batch4.json', 'utf8')) as {
  baseline: string;
  alignment: Array<{ name: string; fullText: string; duration: number; timing: TimingResult; vocabulary?: VocabularyEntry[]; expected?: unknown; error?: string }>;
  quality: { captions: CaptionSegment[]; vocabulary: string[]; duration: number; cases: Array<{ settings: QaProfileSettings; expected: ReviewIssue[] }> };
};

// Unicode 17 groups Khmer consonant clusters differently from Unicode 16.
// Keep both frozen pre-Batch-4 results; never regenerate expected QA from the
// candidate or change production segmentation merely to match one Node build.
const unicode17Golden = JSON.parse(readFileSync('tests/fixtures/performance-batch4-unicode17.json', 'utf8')) as {
  baseline: string;
  probeSegments: string[];
  cases: Array<{ id: string; expected: ReviewIssue[] }>;
};

function stableAlignment(result: ReturnType<typeof alignGeminiToTiming>) {
  return JSON.parse(JSON.stringify({ ...result, tokens: result.tokens.map(({ id: _id, ...token }) => token) }));
}

/**
 * The frozen pre-Batch-4 fixture is historical and must remain unchanged.
 * Phase 2 deliberately downgrades legacy one-to-one ASR fallback anchors from
 * ready ('stt') to review-required ('stt-split'): their word probability is not
 * proof of exact forced alignment to final wording. The advisory low-confidence
 * count now includes every such unverified word boundary as well, including
 * already-estimated and interpolated tokens. All other fields still compare to
 * the independent frozen golden: actual timestamps, text, lexical confidence,
 * match score, model information and alignment coverage.
 */
function reviewedPhase2AlignmentExpected(expected: unknown, timing: TimingResult) {
  const unverifiedAsr = timing.directAlignment === false
    || timing.engine === 'faster-whisper-local'
    || (Boolean(timing.fallbackReason) && timing.directAlignment !== true);
  if (!unverifiedAsr || !expected || typeof expected !== 'object' || !('tokens' in expected)) return expected;
  const entry = expected as {
    tokens: Array<{ timingSource?: string }>;
    diagnostics: { totalTokens: number; lowConfidenceTokens: number };
  };
  return {
    ...entry,
    // Split anchors require direct KFA evidence. These frozen ASR cases
    // predate the field and must explicitly produce an empty list.
    measuredSplitAnchors: [],
    tokens: entry.tokens.map((token) => token.timingSource === 'stt'
      ? { ...token, timingSource: 'stt-split' }
      : token),
    // These frozen fixtures all use faster-whisper word timestamps, so every
    // displayed token is either an ASR anchor, a derived split or interpolation.
    diagnostics: { ...entry.diagnostics, lowConfidenceTokens: entry.diagnostics.totalTokens },
  };
}

test('QA reuses segmentation setup and does not search the caption array while sorting', () => {
  let constructions = 0;
  const original = Intl.Segmenter;
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!;
  Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: new Proxy(original, { construct(target, args) { constructions += 1; return Reflect.construct(target, args); } }) });
  try {
    const captions: CaptionSegment[] = Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, startMs: i * 1000, endMs: i * 1000 + 100, text: 'ខ្មែរ AI' }));
    Object.defineProperty(captions, 'findIndex', { value() { throw new Error('Per-comparison caption search'); } });
    assert.equal(analyzeCaptions(captions, []).length, 50);
    assert.equal(analyzeCaptions(captions, []).length, 50);
    assert.ok(constructions <= 1, `Expected reused segmenter, constructed ${constructions}`);
  } finally { Object.defineProperty(Intl, 'Segmenter', descriptor); }
});

test('QA preserves complete warning objects/order for Khmer, duplicates, locks and all profiles', () => {
  const { captions, vocabulary, duration, cases } = golden.quality;
  const probe = [...new Intl.Segmenter('km', { granularity: 'grapheme' }).segment('ខ្មែរ')].map((part) => part.segment);
  const useUnicode17 = JSON.stringify(probe) === JSON.stringify(unicode17Golden.probeSegments);
  if (!useUnicode17) assert.deepEqual(probe, ['ខ្', 'មែ', 'រ'], 'Unreviewed native Khmer segmentation needs independent baseline evidence');
  assert.equal(unicode17Golden.baseline, golden.baseline, 'Both goldens must come from the same unmodified source');
  assert.deepEqual(unicode17Golden.cases.map(({ id }) => id), cases.map(({ settings }) => settings.id));
  const before = structuredClone(captions);
  for (const [index, { settings, expected }] of cases.entries()) {
    assert.deepEqual(analyzeCaptions(captions, vocabulary, settings, duration), useUnicode17 ? unicode17Golden.cases[index].expected : expected, settings.id);
  }
  assert.deepEqual(captions, before, 'QA must not change caption data');
  assert.deepEqual(analyzeCaptions([], []), []);
});

test('QA duplicate-ID order is first occurrence and new calls see edits/reordering', () => {
  const captions: CaptionSegment[] = [
    { id: 'a', text: '', startMs: 0, endMs: 1000 },
    { id: 'b', text: '', startMs: 2000, endMs: 3000 },
    { id: 'a', text: '', startMs: 4000, endMs: 5000 },
  ];
  assert.deepEqual(analyzeCaptions(captions, []).map((issue) => issue.captionId), ['a', 'b']);
  assert.deepEqual(analyzeCaptions([captions[1], captions[0], captions[2]], []).map((issue) => issue.captionId), ['b', 'a']);
  assert.deepEqual(analyzeCaptions([{ id: 'a', text: 'hello', startMs: 0, endMs: 1000, approved: true }], [], QA_PROFILES['capcut-srt']), []);
});

test('reconciliation preserves frozen timings/diagnostics except reviewed Phase 2 fallback provenance', () => {
  for (const entry of golden.alignment) {
    const before = structuredClone(entry.timing);
    const run = () => alignGeminiToTiming(entry.fullText, entry.timing, entry.duration, entry.vocabulary);
    if (entry.error) assert.throws(run, { message: entry.error }, entry.name);
    else assert.deepEqual(stableAlignment(run()), reviewedPhase2AlignmentExpected(entry.expected, entry.timing), entry.name);
    assert.deepEqual(entry.timing, before, `${entry.name}: input mutation`);
  }
});

test('timing normalization reads each word once per call and refreshes changed wording', () => {
  const texts = ['alpha', 'beta', 'gamma'];
  const reads = [0, 0, 0];
  const words: TimingWord[] = texts.map((_, i) => ({
    get text() { reads[i] += 1; return texts[i]; }, startMs: i * 1000, endMs: i * 1000 + 800,
  }));
  const timing: TimingResult = { transcript: '', words, engine: 'faster-whisper-local', provider: 'local', model: 'synthetic' };
  assert.equal(alignGeminiToTiming(texts.join(' '), timing, 4000).diagnostics.alignmentCoverage, 1);
  assert.deepEqual(reads, [1, 1, 1]);
  texts[1] = 'delta';
  const updated = alignGeminiToTiming(texts.join(' '), timing, 4000);
  assert.deepEqual(reads, [2, 2, 2]);
  assert.equal(updated.tokens[1].text, 'delta');
  assert.equal(updated.diagnostics.meanAlignmentScore, 1);
});

test('preview lookahead matches the original suffix/filter for every starting index', () => {
  const states: CaptionRenderState[] = Array.from({ length: 5000 }, (_, i) => ({ atMs: i * 100, endMs: i * 100 + 100, key: i % 3 ? String(i % 19) : '', text: i % 3 ? 'ខ្មែរ' : '' }));
  for (let start = 0; start < states.length + 5; start += 1) {
    const expected = states.slice(start).filter((state) => state.key).slice(0, 8);
    const actual = captionPreviewLookahead(states, start);
    assert.deepEqual(actual, expected);
    actual.forEach((state, i) => assert.equal(state, expected[i], 'retain state identity and duplicates'));
  }
  assert.deepEqual(captionPreviewLookahead([], 0), []);
});

test('preview lookahead never reads the suffix after its eighth drawable state', () => {
  const states: CaptionRenderState[] = Array.from({ length: 9 }, (_, i) => ({ atMs: i, endMs: i + 1, key: String(i), text: 'ខ្មែរ' }));
  Object.defineProperty(states, 8, { get() { throw new Error('Unnecessary suffix read'); } });
  assert.equal(captionPreviewLookahead(states, 0).length, 8);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const settleTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

test('generation overlap starts primary local work while secondary cloud work remains in flight', async () => {
  const primary = deferred<string>();
  const secondary = deferred<string>();
  const followup = deferred<string>();
  let followupInput = '';
  let completed = false;

  const resultPromise = settlePairWithPrimaryFollowup(
    primary.promise,
    secondary.promise,
    async (value) => {
      followupInput = value;
      return followup.promise;
    },
  ).then((value) => {
    completed = true;
    return value;
  });

  primary.resolve('acoustic');
  await settleTurn();
  assert.equal(followupInput, 'acoustic');
  assert.equal(completed, false, 'secondary listen must still be collected before returning');

  followup.resolve('aligned-acoustic');
  await settleTurn();
  assert.equal(completed, false);

  secondary.resolve('contextual');
  const result = await resultPromise;
  assert.deepEqual(result.tasks, [
    { status: 'fulfilled', value: 'acoustic' },
    { status: 'fulfilled', value: 'contextual' },
  ]);
  assert.deepEqual(result.primaryFollowup, { status: 'fulfilled', value: 'aligned-acoustic' });
});

test('generation overlap preserves settled failures without unhandled dependent work', async () => {
  const primary = deferred<string>();
  const secondary = deferred<string>();
  let followupCalls = 0;
  const resultPromise = settlePairWithPrimaryFollowup(
    primary.promise,
    secondary.promise,
    async () => {
      followupCalls += 1;
      return 'unexpected';
    },
  );

  const primaryError = new Error('acoustic listen failed');
  primary.reject(primaryError);
  secondary.resolve('contextual');
  const result = await resultPromise;

  assert.equal(followupCalls, 0);
  assert.equal(result.tasks[0].status, 'rejected');
  assert.equal(result.tasks[1].status, 'fulfilled');
  assert.equal(result.primaryFollowup.status, 'rejected');
  if (result.primaryFollowup.status === 'rejected') assert.equal(result.primaryFollowup.reason, primaryError);
});

test('generation overlap retains dependent failure until independent work settles', async () => {
  const primary = deferred<string>();
  const secondary = deferred<string>();
  const alignmentError = new Error('local timing failed');
  let returned = false;
  const resultPromise = settlePairWithPrimaryFollowup(
    primary.promise,
    secondary.promise,
    async () => { throw alignmentError; },
  ).then((value) => {
    returned = true;
    return value;
  });

  primary.resolve('acoustic');
  await settleTurn();
  assert.equal(returned, false, 'the secondary listen is still allowed to finish');

  secondary.resolve('contextual');
  const result = await resultPromise;
  assert.equal(result.primaryFollowup.status, 'rejected');
  if (result.primaryFollowup.status === 'rejected') assert.equal(result.primaryFollowup.reason, alignmentError);
});
