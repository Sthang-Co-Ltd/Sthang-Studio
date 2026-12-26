import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CAPTION_APPEARANCE, buildCaptionWordTiming, captionFileBlockers, resolveCaptionWordTiming, serializeCaptionFile, type CaptionSegment } from '../packages/shared/src/index.js';
import { buildExportCaptionIssues, exportLayoutKey, groupExportChecks } from '../apps/web/src/export-checks.js';
import { analyzeCaptions, deriveCaptionReview } from '../apps/web/src/review.js';
import { createExportWorkspaceSession } from '../apps/web/src/export-session.js';

const caption = (id: string, text = 'ខ្មែរកម្ពុជា', startMs = 100, endMs = 1500): CaptionSegment => ({ id, text, startMs, endMs });
const appearance = { ...DEFAULT_CAPTION_APPEARANCE };
function issues(captions: CaptionSegment[], format: Parameters<typeof buildExportCaptionIssues>[0]['format'], look = appearance) {
  return buildExportCaptionIssues({ captions, format, appearance: look, reviewIssues: analyzeCaptions(captions, []), durationMs: 5000 });
}

test('Review counts pending flagged captions while Export counts checks for this output', () => {
  const captions = [
    { ...caption('first', 'កម្ពុជា CapCut', 100, 1000), timingQuality: 'low' as const },
    { ...caption('second', 'ខ្មែររបស់យើង', 1200, 2200), timingQuality: 'low' as const },
    caption('third', 'Third caption', 2400, 3300),
  ];
  const highlighted = { ...appearance, highlightMode: 'word' as const };
  const review = deriveCaptionReview(captions, []);
  assert.deepEqual(review.queueIds, ['first', 'second']);
  assert.ok(review.issues[0].reasons.length > 1);
  const check = (format: Parameters<typeof issues>[1], look: typeof appearance = highlighted) =>
    groupExportChecks(issues(captions, format, look));
  for (const format of ['video', 'ass', 'bundle'] as const) {
    const result = check(format);
    assert.equal(result.issues.length, 5);
    assert.deepEqual(result.counts, { blockers: 0, captions: 2, words: 3, previousLayout: 0 });
  }
  for (const format of ['srt', 'vtt', 'ttml', 'data'] as const) {
    assert.deepEqual(check(format).counts, { blockers: 0, captions: 2, words: 0, previousLayout: 0 });
  }
  assert.deepEqual(check('video', appearance).counts, check('srt').counts);
  assert.deepEqual(check('word-srt').counts, { blockers: 3, captions: 2, words: 0, previousLayout: 0 });
  captions[0].approved = true;
  assert.deepEqual(deriveCaptionReview(captions, []).queueIds, ['second']);
  assert.equal(check('video').counts.captions, 2, 'weak timing still merits an export check after approval');
  const info = [caption('name', 'AI')];
  assert.deepEqual(deriveCaptionReview(info, []).queueIds, ['name']);
  assert.deepEqual(groupExportChecks(issues(info, 'srt')).counts, { blockers: 0, captions: 0, words: 0, previousLayout: 0 });
});

test('a stale word track has one repair with both diagnostics, even if the format also needs usable words', () => {
  const cue = caption('stale', 'corrected');
  cue.wordTiming = { version: 1, text: 'stale', words: [
    { id: 'one', startOffset: 0, endOffset: 5, startMs: 100, endMs: 900, source: 'manual' },
  ] };
  for (const format of ['word-srt', 'word-vtt', 'ass', 'bundle'] as const) {
    const raw = issues([cue], format, { ...appearance, highlightMode: 'word' });
    const snapshot = structuredClone(raw);
    const result = groupExportChecks(raw);
    assert.deepEqual(result.counts, { blockers: 1, captions: 0, words: 0, previousLayout: 0 });
    assert.equal(result.issues.length, 1);
    const [blocker] = result.issues;
    assert.equal(blocker.repair, 'word-timing');
    assert.equal(blocker.severity, 'blocker');
    assert.match(blocker.reasons.join(' '), /cannot be archived/);
    assert.match(blocker.reasons.join(' '), /different caption text/);
    assert.equal(blocker.reasonMessages?.length, blocker.reasons.length);
    assert.deepEqual(raw, snapshot);
  }
  const marked: CaptionSegment = { ...cue, wordTiming: { ...cue.wordTiming, evidence: 2 } };
  const { issues: [blocked] } = groupExportChecks(issues([marked], 'word-vtt'));
  assert.equal(blocked.reasons.filter((reason) => reason.includes('different caption text')).length, 1);
  assert.equal(blocked.reasonMessages?.at(-1)?.key, 'export.issue.wordFilesRequireTiming');
});

test('a file blocker does not repeat as the same suggestion or hide a separate check', () => {
  const blank = caption('blank', '');
  assert.deepEqual(groupExportChecks(issues([blank], 'srt')).counts, { blockers: 1, captions: 0, words: 0, previousLayout: 0 });
  assert.deepEqual(groupExportChecks(issues([blank], 'video')).counts, { blockers: 1, captions: 0, words: 0, previousLayout: 0 });
  const two = [blank, caption('another', '  ', 1750, 3000)];
  assert.deepEqual(groupExportChecks(issues(two, 'video')).counts, { blockers: 1, captions: 0, words: 0, previousLayout: 0 });
  assert.equal(groupExportChecks(issues(two, 'srt')).counts.blockers, 2);
  const mixed = [blank, caption('usable', 'Hello', 1750, 3000)];
  assert.deepEqual(groupExportChecks(issues(mixed, 'video')).counts, { blockers: 0, captions: 1, words: 0, previousLayout: 0 });
  for (const format of ['srt', 'video'] as const) assert.equal(groupExportChecks(issues([], format)).counts.blockers, 1);
  const late = { ...caption('late', 'late', 4500, 5500), timingQuality: 'low' as const };
  const result = groupExportChecks(buildExportCaptionIssues({ captions: [late], reviewIssues: analyzeCaptions([late], [], undefined, 5000),
    durationMs: 5000, appearance, format: 'srt' }));
  assert.deepEqual(result.counts, { blockers: 1, captions: 1, words: 0, previousLayout: 0 });
  assert.deepEqual(result.issues[1].reasons, ['Timing may be off']);
  const overByTenMs = [caption('slightly-late', 'Hello', 4000, 5010)];
  assert.deepEqual(deriveCaptionReview(overByTenMs, [], undefined, 5000).queueIds, []);
  assert.equal(groupExportChecks(issues(overByTenMs, 'srt')).counts.blockers, 1);
});

test('extracting file and overlap problems does not promote informational names to advice', () => {
  const late = [caption('late', 'AI', 4000, 5100)];
  const reviewIssues = analyzeCaptions(late, [], undefined, 5000);
  const flagged = buildExportCaptionIssues({ captions: late, format: 'srt', durationMs: 5000, appearance, reviewIssues });
  assert.deepEqual(groupExportChecks(flagged).counts, { blockers: 1, captions: 0, words: 0, previousLayout: 0 });
  const pair = [caption('prev', 'Hello', 0, 1200), caption('next', 'AI', 1100, 2400)];
  assert.deepEqual(issues(pair, 'video').map(issue => issue.id), ['overlap:prev:next']);
  const repeated = [...pair, caption('other', 'Wave', 2700, 3700), caption('next', 'Back', 3900, 4800)];
  assert.deepEqual(issues(repeated, 'video').map(issue => issue.captionIds), [['prev', 'next']]);
});

test('word repairs belong to individual rows even when a legacy ID repeats', () => {
  const missing = caption('same', 'first', 100, 1200);
  const stale = caption('same', 'second', 1400, 2200);
  stale.wordTiming = { version: 1, text: 'stale', words: [
    { id: 'w', startOffset: 0, endOffset: 5, startMs: 1440, endMs: 1910, source: 'manual' },
  ] };
  for (const first of [missing, { ...missing, wordTiming: stale.wordTiming }]) {
    const result = groupExportChecks(issues([first, stale], 'word-srt'));
    assert.equal(result.counts.blockers, 2);
    assert.deepEqual(result.issues.map(({ captionIndex }) => captionIndex), [0, 1]);
    assert.equal(result.issues[0].reasons.some((text) => text.includes('cannot be archived')), Boolean(first.wordTiming));
    assert.match(result.issues[1].reasons.join(' '), /cannot be archived/);
  }
});

test('a current blocker stays ahead of a full page of previous layout suggestions', () => {
  const [blocker] = issues([caption('blank', '')], 'ass');
  const previous = Array.from({ length: 8 }, (_, i) => ({ ...blocker, id: 'layout:previous:' + i,
    severity: 'advisory' as const, repair: 'appearance' as const }));
  const result = groupExportChecks([...previous, blocker]);
  assert.deepEqual(result.issues, [blocker, ...previous]);
  assert.deepEqual(result.counts, { blockers: 1, captions: 0, words: 0, previousLayout: 8 });
});

test('readability and weak timing remain advisory while invalid caption files identify blockers', () => {
  const captions = [{ ...caption('first'), timingQuality: 'low' as const }, caption('empty', '', 1600, 2200), caption('late', 'past source', 4500, 5500)];
  const result = issues(captions, 'srt');
  assert.deepEqual(result.filter((issue) => issue.severity === 'blocker').map((issue) => issue.captionIds), [['empty'], ['late']]);
  assert.equal(result.find((issue) => issue.id === 'review:first')?.severity, 'advisory');
  assert.ok(result.find((issue) => issue.id === 'review:first')!.reasons.includes('Timing may be off'));
  assert.equal(result.find((issue) => issue.captionIds[0] === 'empty' && issue.severity === 'blocker')?.repair, 'caption');
  assert.equal(result.find((issue) => issue.captionIds[0] === 'late' && issue.severity === 'blocker')?.repair, 'timing');
  assert.ok(result.slice(0, 2).every((issue) => issue.severity === 'blocker'));
});

test('overlap review links both exact captions and keeps other reasons on their own caption', () => {
  const captions = [caption('long-a', 'first', 0, 3000), { ...caption('short-b', 'second', 2000, 2600), timingQuality: 'low' as const }];
  const result = issues(captions, 'video');
  assert.deepEqual(deriveCaptionReview(captions, []).queueIds, ['short-b']);
  assert.deepEqual(groupExportChecks(result).counts, { blockers: 0, captions: 2, words: 0, previousLayout: 0 });
  const overlap = result.find((issue) => issue.id.startsWith('overlap:'))!;
  assert.deepEqual(overlap.captionIds, ['long-a', 'short-b']);
  assert.equal(overlap.repair, 'timing');
  assert.equal(overlap.severity, 'advisory');
  assert.deepEqual(result.find((issue) => issue.id === 'review:short-b')?.captionIds, ['short-b']);
  assert.doesNotMatch(result.find((issue) => issue.id === 'review:short-b')!.reasons.join(), /Overlaps/);
});

test('export groups an overlap by code even when its label changes', () => {
  const captions = [caption('first', 'Earlier', 0, 2000), caption('second', 'Later', 1000, 2500)];
  const reviewIssues = analyzeCaptions(captions, []);
  const reason = reviewIssues[0].reasons.find(({ code }) => code === 'overlap')!;
  reason.label = 'These two cues play together';
  const result = buildExportCaptionIssues({ captions, reviewIssues, format: 'video', appearance });
  assert.deepEqual(result.map(({ id, captionIds }) => ({ id, captionIds })), [
    { id: 'overlap:first:second', captionIds: ['first', 'second'] },
  ]);
});

test('word timing blocks only selected word files and stays advisory for styled video or bundle', () => {
  const captions = [caption('missing')];
  for (const format of ['srt', 'vtt', 'ttml', 'data'] as const) {
    assert.ok(!issues(captions, format, { ...appearance, highlightMode: 'word' }).some((issue) => issue.id.startsWith('words:')));
  }
  for (const format of ['word-srt', 'word-vtt'] as const) {
    const issue = issues(captions, format).find((item) => item.id === 'words:missing')!;
    assert.equal(issue.severity, 'blocker'); assert.equal(issue.repair, 'word-timing');
  }
  for (const format of ['video', 'ass', 'bundle'] as const) {
    assert.equal(issues(captions, format, { ...appearance, highlightMode: 'word' }).find((item) => item.id === 'words:missing')?.severity, 'advisory');
  }
  assert.ok(!issues(captions, 'video').some((issue) => issue.id.startsWith('words:')));
});

test('all-ready bundles reject word-file-only cue defects on the affected caption without blocking plain SRT', () => {
  const multiline = caption('multiline', 'Hello\nworld', 0, 1200);
  multiline.wordTiming = { version: 1, text: multiline.text, words: [
    { id: 'hello', startOffset: 0, endOffset: 5, startMs: 100, endMs: 500, source: 'manual' },
    { id: 'world', startOffset: 6, endOffset: 11, startMs: 600, endMs: 1000, source: 'manual' },
  ] };
  const original = structuredClone(multiline);
  assert.equal(resolveCaptionWordTiming(multiline).state, 'ready', 'readiness must accept the exact saved word track');
  assert.doesNotThrow(() => serializeCaptionFile({ captions: [multiline] }, 'srt'));
  assert.deepEqual(issues([multiline], 'srt').filter((issue) => issue.severity === 'blocker'), []);

  for (const format of ['word-srt', 'word-vtt', 'bundle'] as const) {
    const blockers = issues([multiline], format).filter((issue) => issue.severity === 'blocker');
    assert.ok(blockers.some((issue) => issue.captionIds.length === 1 && issue.captionIds[0] === 'multiline'
      && issue.repair === 'caption' && /blank line/i.test(issue.reasons.join(' '))),
    `${format} must identify the word-file-only blank line and offer the exact caption repair`);
  }

  const clean = caption('clean', 'Hello world', 0, 1200);
  clean.wordTiming = { version: 1, text: clean.text, words: [
    { id: 'hello-ok', startOffset: 0, endOffset: 5, startMs: 100, endMs: 500, source: 'manual' },
    { id: 'world-ok', startOffset: 6, endOffset: 11, startMs: 600, endMs: 1000, source: 'manual' },
  ] };
  assert.deepEqual(issues([clean], 'bundle').filter((issue) => issue.severity === 'blocker'), [],
    'a normal all-ready bundle must remain available');

  const unready = caption('unready', 'Missing word track', 1300, 2000);
  assert.deepEqual(issues([multiline, unready], 'bundle').filter((issue) => issue.severity === 'blocker'), [],
    'one unready caption omits both word files, so the otherwise problematic word cue must not block the kit');
  assert.equal(issues([multiline, unready], 'bundle').find((issue) => issue.id === 'words:unready')?.severity, 'advisory');
  assert.deepEqual(multiline, original, 'preflight must not normalize or mutate source text, timestamps, or word evidence');
});

test('ready and stale Khmer word tracks use the same readiness authority without mutating text', () => {
  const cue = caption('ready', 'ខ្មែរ AI');
  cue.wordTiming = buildCaptionWordTiming(cue, [
    { id: 'khmer', text: 'ខ្មែរ', startMs: 150, endMs: 600, spaceBefore: false, timingSource: 'stt' },
    { id: 'ai', text: 'AI', startMs: 700, endMs: 1200, spaceBefore: true, timingSource: 'stt' },
  ])!;
  const before = structuredClone(cue);
  assert.ok(!issues([cue], 'word-srt').some((issue) => issue.id.startsWith('words:')));
  assert.equal(issues([{ ...cue, text: 'ខ្មែរ API' }], 'word-srt').find((issue) => issue.id === 'words:ready')?.severity, 'blocker');
  for (const format of ['srt', 'vtt', 'ttml', 'data', 'ass', 'bundle'] as const) {
    assert.ok(issues([{ ...cue, text: 'ខ្មែរ API' }], format).some((issue) => issue.severity === 'blocker' && issue.repair === 'word-timing'));
  }
  assert.deepEqual(cue, before);
});

test('a native check belongs to the complete draft, source, look, resolution and font discovery', () => {
  const value = { projectId: 'a', media: { filename: 'a.mp4', size: 123 }, captions: [caption('one')], appearance,
    resolution: 'source', fontRevision: 1, capabilityRevision: 1 };
  const key = exportLayoutKey(value);
  assert.equal(key, exportLayoutKey(structuredClone(value)));
  for (const patch of [
    { projectId: 'b' }, { media: { filename: 'replacement.mp4', size: 123 } }, { media: { filename: 'a.mp4', size: 124 } },
    { captions: [{ ...value.captions[0], text: 'ថ្មី' }] }, { captions: [{ ...value.captions[0], endMs: 1700 }] },
    { captions: [{ ...value.captions[0], wordTiming: { version: 1 as const, text: value.captions[0].text, words: [] } }] },
    { appearance: { ...appearance, fontSize1080: 90 } }, { resolution: '720p' }, { fontRevision: 2 }, { capabilityRevision: 2 },
  ]) assert.notEqual(key, exportLayoutKey({ ...value, ...patch }));
});

test('fresh editor visits get independent video and caption defaults', () => {
  const video = createExportWorkspaceSession(true);
  video.settings.resolution = '2160p'; video.handoff.destination = 'premiere';
  const next = createExportWorkspaceSession(true);
  assert.equal(next.settings.resolution, 'source');
  assert.equal(next.handoff.destination, 'capcut-desktop');
  assert.equal(next.outputMode, 'video');
  assert.equal(createExportWorkspaceSession(false).outputMode, 'captions');
});

test('serializer-specific text and timestamp failures are actionable without blocking other formats', () => {
  for (const text of ['bad\u0000text', 'bad\uD800text', 'x'.repeat(10_001)]) {
    assert.ok(issues([caption('invalid', text)], 'srt').some((issue) => issue.severity === 'blocker' && issue.captionIds[0] === 'invalid'));
  }
  const blankLine = [caption('blank', 'first\n\nsecond')];
  assert.ok(issues(blankLine, 'srt').some((issue) => issue.severity === 'blocker'));
  assert.ok(!issues(blankLine, 'ttml').some((issue) => issue.severity === 'blocker'));
  const fractional = [caption('tiny', 'short', 100.1, 100.2)];
  assert.ok(issues(fractional, 'srt').some((issue) => issue.severity === 'blocker' && issue.repair === 'timing'));
  assert.ok(!issues(fractional, 'data').some((issue) => issue.severity === 'blocker'));
  const ass = [caption('ass', 'short', 101, 104)];
  assert.ok(issues(ass, 'ass').some((issue) => issue.severity === 'blocker' && issue.repair === 'timing'));
  assert.ok(!issues(ass, 'srt').some((issue) => issue.severity === 'blocker'));
});

test('video checks follow the rounded render clock while SRT keeps millisecond timing', () => {
  const tiny = { ...caption('tiny', 'Hello', 101, 104), approved: true };
  const original = structuredClone(tiny);
  const blocked = (cues: CaptionSegment[]) => issues(cues, 'video').filter(issue => issue.severity === 'blocker');
  const result = blocked([tiny]);
  assert.equal(result.length, 1);
  assert.equal(result[0].repair, 'timing');
  assert.deepEqual(result[0].captionIds, ['tiny']);
  assert.equal(result[0].reasonMessages?.[0]?.key, 'export.issue.videoTiming');
  const suggestions = issues([tiny], 'video').filter(issue => issue.severity === 'advisory');
  assert.deepEqual(suggestions.map(issue => issue.reasons), [['Too fast to read']],
    'keep the independent reading-speed check without counting the short duration twice');
  assert.equal(groupExportChecks(issues([tiny], 'srt')).counts.blockers, 0);
  assert.match(serializeCaptionFile({ captions: [tiny] }, 'srt').text, /00:00:00,101 --> 00:00:00,104/);
  assert.deepEqual(tiny, original);

  // Both spans last 3 ms. Only the second crosses a rounding boundary.
  assert.deepEqual(blocked([{ ...tiny, startMs: 102, endMs: 105 }]), []);
  const blank = caption('blank', '   ', 101, 104);
  assert.deepEqual(blocked([blank, caption('normal', 'Hello', 300, 1500)]), []);
  const repeated = blocked([tiny, { ...tiny, startMs: 111, endMs: 114 }]);
  assert.deepEqual(repeated.map(issue => issue.captionIndex), [0, 1]);
  assert.equal(new Set(repeated.map(issue => issue.id)).size, 2);
});

test('portable file size is a global blocker below the allowed caption and word counts', () => {
  const text = Array(5000).fill('a').join(' ');
  const captions: CaptionSegment[] = Array.from({ length: 6 }, (_, index) => ({
    ...caption(`large-${index}`, text), wordTiming: { version: 1, text, words: Array.from({ length: 5000 }, (_, word) => ({
      id: `w-${word}`, startOffset: word * 2, endOffset: word * 2 + 1,
      startMs: null, endMs: null, source: 'estimated' as const, needsReview: true,
    })) },
  }));
  for (const format of ['data', 'bundle'] as const) {
    const blockers = captionFileBlockers({ captions }, format);
    assert.ok(blockers.some((issue) => issue.captionIndex === null && /byte.*limit/.test(issue.message)));
  }
  assert.equal(captionFileBlockers({ captions }, 'srt').length, 0);
});
