import test from 'node:test';
import assert from 'node:assert/strict';
import type { CaptionSegment, QaProfileSettings } from '@kcs/shared';
import { analyzeCaptions, deriveCaptionReview, QA_PROFILES, reviewAfterApproval, visibleReviewIndices } from '../apps/web/src/review.js';
import { captionIndices } from '../apps/web/src/caption-selection.js';

const settings = QA_PROFILES['khmer-tiktok-comfortable'];
const cue = (id: string, text: string, startMs = 200, endMs = 1800): CaptionSegment =>
  ({ id, text, startMs, endMs, timingQuality: 'high', timingSource: 'stt', approved: false });

test('Review groups findings by severity and first ID, but queues unapproved rows in draft order', () => {
  const rows = [
    cue('info', 'AI', 0, 1000),
    cue('twin', 'first', 1200, 2200),
    cue('error', '', 2400, 3400),
    { ...cue('twin', '', 3600, 4600), approved: true },
    cue('twin', 'other', 4800, 5800),
    cue('warning', 'two  spaces', 6000, 7000),
  ];
  const review = deriveCaptionReview(rows, []);
  assert.deepEqual(review.issues.map(({ captionId }) => captionId), ['twin', 'error', 'warning', 'info']);
  assert.equal(review.issueMap.size, 4);
  for (const issue of review.issues) assert.equal(review.issueMap.get(issue.captionId), issue);
  assert.deepEqual(review.queueIds, ['info', 'twin', 'error', 'twin', 'warning']);
  assert.deepEqual(review.queueIndices, [0, 1, 2, 4, 5]);
  assert.equal(review.reviewedFlags, false);
  assert.equal(visibleReviewIndices(rows, review, 'twin'), review.queueIndices);
});

test('approval advances by last occurrence, including duplicate IDs and wrapped remaining counts', () => {
  const advance = (ids: string[], selected: string[]) => {
    const rows = ids.map((id) => cue(id, ''));
    return reviewAfterApproval(rows, captionIndices(rows), ids, new Set(selected));
  };
  assert.deepEqual(advance(['a', 'b', 'c'], ['b', 'a']), { nextId: 'c', wrapped: false, remainingCount: 1 });
  assert.deepEqual(advance(['a', 'b', 'c'], ['c']), { nextId: 'a', wrapped: true, remainingCount: 2 });
  assert.deepEqual(advance(['a', 'b', 'a', 'c'], ['a']), { nextId: 'c', wrapped: false, remainingCount: 2 });
  assert.deepEqual(advance(['a', 'b', 'c', 'a'], ['b']), { nextId: 'a', wrapped: false, remainingCount: 3 });
  assert.deepEqual(advance(['a', 'b', 'a'], ['b', 'a']), { nextId: null, wrapped: false, remainingCount: 0 });
});

test('approval-only flags count toward completion without entering Review or Export', () => {
  for (const row of [
    cue('a', 'ខ្មែរ words'),
    cue('a', 'AI'),
    { ...cue('a', 'check'), timingQuality: 'medium' as const },
    { ...cue('a', 'check'), timingSource: 'stt-split' as const },
  ]) {
    const approved = { ...row, approved: true };
    const review = deriveCaptionReview([approved], []);
    assert.deepEqual(review.issues, []);
    assert.equal(review.issueMap.size, 0);
    assert.deepEqual(review.queueIds, []);
    assert.equal(review.reviewedFlags, true);
    const pending = deriveCaptionReview([row], []);
    assert.deepEqual(pending.queueIds, ['a']);
    assert.equal(pending.reviewedFlags, false);
  }
  const clean = { ...cue('a', 'ok'), approved: true };
  assert.equal(deriveCaptionReview([clean], []).reviewedFlags, false);
  assert.equal(deriveCaptionReview([], []).reviewedFlags, false);
  const persistent = deriveCaptionReview([{ ...clean, text: '' }], []);
  assert.equal(persistent.issueMap.get('a')?.severity, 'error');
  assert.equal(persistent.reviewedFlags, true);
});

test('editing keeps cleared unapproved twins visible without adding them to the decision queue', () => {
  const rows = [
    cue('edit', 'first', 0, 1000),
    cue('flag', 'AI', 1200, 2200),
    { ...cue('edit', 'second', 2400, 3400), approved: true },
    cue('edit', 'third', 3600, 4600),
  ];
  const review = deriveCaptionReview(rows, []);
  assert.deepEqual(visibleReviewIndices(rows, review, 'edit'), [0, 1, 3]);
  assert.equal(visibleReviewIndices(rows, review, null), review.queueIndices);
  assert.deepEqual(review.queueIndices, [1]);
  assert.deepEqual(review.queueIds, ['flag']);
});

// Fresh identities cannot hit the object cache. Compare every warm mutation with
// that uncached calculation, including full ordering, severity and exact reasons.
function check(captions: CaptionSegment[], vocabulary: string[] = [], profile: QaProfileSettings = settings, duration = 5000) {
  const cold = analyzeCaptions(captions.map((caption) => ({ ...caption })), vocabulary, profile, duration);
  const warm = analyzeCaptions(captions, vocabulary, profile, duration);
  assert.deepEqual(warm, cold);
  return warm;
}

test('cached Khmer, combining clusters, CRLF and blank-line metrics equal fresh calculations after in-place text edits', () => {
  const caption = cue('a', 'សួស្តី កម្ពុជា AI');
  check([caption]);
  for (const text of [
    'ក្រុមហ៊ុន  OpenAI 5.6',
    'ខ្ញុំស្រឡាញ់កម្ពុជាៗ',
    'e\u0301 café កម្ពុជា',
    'បន្ទាត់ទីមួយ\r\nsecond line\r\n\r\nបន្ទាត់ចុងក្រោយ',
    ' \t\r\n ',
    '',
    'សួស្តី កម្ពុជា AI',
  ]) {
    caption.text = text;
    check([caption]);
  }
  caption.text = 'a\r\nb\r\nc';
  assert.equal(check([caption])[0].reasons.some((reason) => reason.code === 'too-many-lines' && reason.hint === '3 lines (target: 2 or fewer).'), true);
  caption.text = '';
  assert.equal(check([caption])[0].reasons.some((reason) => reason.code === 'empty' && reason.label === 'No text'), true);
});

test('cached text never caches timing, approval, provenance, vocabulary, QA or media decisions', () => {
  const caption = cue('a', 'កម្ពុជា AI 5.6 alias');
  check([caption]);
  caption.approved = true;
  let issues = check([caption]);
  assert.equal(issues.some((issue) => issue.reasons.some((reason) => reason.code === 'mixed-language')), false);
  caption.approved = false;
  issues = check([caption]);
  assert.equal(issues.some((issue) => issue.reasons.some((reason) => reason.code === 'mixed-language')), true);
  caption.startMs = -10; caption.endMs = 80; caption.timingQuality = 'low'; caption.timingSource = 'interpolated';
  issues = check([caption], ['Canonical | alias'], { ...settings, maxCps: 2, maxCharsPerLine: 3, maxLines: 1 }, 50);
  const reasons = issues.flatMap((issue) => issue.reasons);
  for (const expected of ['Timing may be off', 'Starts before the video', 'Ends after the video', 'Use “Canonical” for “alias”']) {
    assert.equal(reasons.some((reason) => reason.label === expected), true, expected);
  }
  assert.equal(reasons.some((reason) => reason.code === 'fast-reading'), true);
  assert.equal(reasons.some((reason) => reason.code === 'long-line'), true);
  assert.equal(check([caption], [], settings, 5000).some((issue) => issue.reasons.some((reason) => reason.code === 'key-term-alias')), false);
});

test('neighbor changes and reordered duplicate IDs retain original issue ordering and reasons', () => {
  const captions = [cue('duplicate', 'same', 200, 700), cue('later', 'same', 750, 1200), cue('duplicate', 'AI', 1400, 1900)];
  check(captions);
  captions[0].endMs = 850;
  let issues = check(captions);
  assert.equal(issues.find((issue) => issue.captionId === 'later')!.reasons.some((reason) => reason.code === 'overlap'), true);
  captions[0].endMs = 730;
  issues = check(captions);
  assert.equal(issues.find((issue) => issue.captionId === 'later')!.reasons.some((reason) => reason.code === 'small-gap' && reason.hint === 'Starts only 20 ms after the previous caption (target: at least 45 ms).'), true);
  captions[0].text = 'different';
  issues = check(captions);
  assert.equal(issues.find((issue) => issue.captionId === 'later')?.reasons.some((reason) => reason.code === 'duplicate'), false);
  check([captions[2], captions[1], captions[0]]);
});

test('review reasons identify the check and what to do, including distinct aliases', () => {
  const first = cue('first', 'Earlier caption', 0, 1600);
  const second = { ...cue('second', 'ខ្មែរ cap cut capkut', 1400, 3000), timingQuality: 'low' as const };
  const reasons = analyzeCaptions([first, second], ['CapCut | cap cut | capkut'])[0].reasons;
  assert.deepEqual(reasons.filter(({ code }) => ['timing-estimated', 'mixed-language', 'key-term-alias', 'overlap'].includes(code)), [
    { code: 'timing-estimated', label: 'Timing may be off', hint: 'Play it and check that the caption matches the voice.', params: {} },
    { code: 'mixed-language', label: 'Check English words', hint: 'Khmer and English are mixed. Check that names and English words are spelled right.', params: {} },
    { code: 'key-term-alias', label: 'Use “CapCut” for “cap cut”', hint: 'Your key terms say “cap cut” should be written “CapCut”.', params: { canonical: 'CapCut', alias: 'cap cut' } },
    { code: 'key-term-alias', label: 'Use “CapCut” for “capkut”', hint: 'Your key terms say “capkut” should be written “CapCut”.', params: { canonical: 'CapCut', alias: 'capkut' } },
    { code: 'overlap', label: 'Overlaps previous', hint: 'It starts before the previous caption ends.', params: {} },
  ]);
});

test('duplicate IDs retain distinct reading speeds and de-duplicate an identical legacy measurement', () => {
  const captions = [cue('same', 'abcd', 0, 100), cue('same', 'abcdef', 1000, 1100), cue('same', 'wxyz', 2000, 2100)];
  const reasons = analyzeCaptions(captions, [])[0].reasons.filter(({ code }) => code === 'fast-reading');
  assert.deepEqual(reasons.map(({ hint }) => hint), [
    'About 40 characters per second (target: 20 or fewer). Viewers may not finish reading it.',
    'About 60 characters per second (target: 20 or fewer). Viewers may not finish reading it.',
  ]);
});

test('warm single-cue changes in a heavy project resegment only changed text', (t) => {
  const original = Intl.Segmenter.prototype.segment;
  let calls = 0;
  Intl.Segmenter.prototype.segment = function (input: string) { calls++; return original.call(this, input); };
  t.after(() => { Intl.Segmenter.prototype.segment = original; });
  const captions = Array.from({ length: 1500 }, (_, index) => cue(`heavy-${index}`, `សួស្តី កម្ពុជា caption ${index}`, index * 2000, index * 2000 + 1800));
  analyzeCaptions(captions, [], settings, 3_000_000);
  assert.ok(calls > 0 && calls <= 4, 'repeated Khmer prefixes share segmentation in the cold pass');
  calls = 0;
  analyzeCaptions(captions, ['Canonical | absent'], { ...settings, maxCps: 18 }, 2_999_000);
  assert.equal(calls, 0);
  captions[750].text += ' edited';
  analyzeCaptions(captions, [], settings, 3_000_000);
  assert.equal(calls, 2);
  calls = 0;
  captions[500].startMs += 10; captions[501].approved = true;
  analyzeCaptions(captions, [], settings, 3_000_000);
  assert.equal(calls, 0);
  for (const caption of captions) caption.approved = true;
  const completed = deriveCaptionReview(captions, [], settings, 3_000_000);
  assert.equal(completed.reviewedFlags, true);
  assert.equal(completed.queueIds.length, 0);
  assert.equal(calls, 0, 'completion must not resegment unapproved copies of the draft');
});

test('randomized cached mutation sequences equal fresh-identity analysis', () => {
  let seed = 0x17ca9e;
  const random = (maximum: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % maximum; };
  const captions = Array.from({ length: 80 }, (_, index) => cue(`c${index % 79}`, `កម្ពុជា AI ${index}`, index * 300, index * 300 + 250));
  check(captions);
  const texts = ['កម្ពុជាៗ', 'កម្ពុជា AI 5.6', 'alias  double space', 'first\r\nsecond\r\nthird', '', 'e\u0301'];
  for (let run = 0; run < 160; run++) {
    const caption = captions[random(captions.length)];
    if (run % 3 === 0) caption.text = texts[random(texts.length)];
    else if (run % 3 === 1) { caption.startMs = random(25000); caption.endMs = caption.startMs + 40 + random(5000); }
    else { caption.approved = !caption.approved; caption.timingQuality = random(2) ? 'low' : 'high'; }
    check(captions, run % 2 ? ['Canonical | alias'] : [], { ...settings, maxCps: 10 + random(20), maxLines: 1 + random(3) }, 23000 + random(2000));
  }
});
