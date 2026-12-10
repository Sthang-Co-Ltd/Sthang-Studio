import { stubHighlightRoutes } from './word-highlight-routes.mjs';
import type { Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { translate } from '../../apps/web/src/i18n/translate.js';
import { buildCaptionWordTiming, type CaptionProject, type CaptionSegment, type TimedToken } from '../../packages/shared/src/index.js';
import { cleanFixtures, createSyntheticWav, expandAppearanceSection, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);
let state: FixtureState;

function makeCue(id: string, text: string, startMs: number, endMs: number, starts: number[], ends: number[]) {
  const tokens: TimedToken[] = text.split(' ').map((word, index) => ({ id: `${id}-w${index}`, text: word, startMs: starts[index], endMs: ends[index], spaceBefore: index > 0, timingSource: 'stt', confidence: .99, alignmentScore: .99 }));
  const caption: CaptionSegment = { id, text, startMs, endMs, timingSource: 'stt', timingQuality: 'high', approved: true };
  caption.wordTiming = buildCaptionWordTiming(caption, tokens);
  return { caption, tokens };
}

test.beforeEach(async ({ page }) => {
  state = await installFixture(page);
  const first = makeCue('c1', 'I love you very much', 200, 2500, [200, 600, 1000, 1550, 2000], [450, 850, 1250, 1750, 2500]);
  const second = makeCue('c2', 'Next caption', 2800, 3600, [2800, 3200], [3100, 3500]);
  const project = state.projects[0] as unknown as CaptionProject;
  project.captions = [first.caption, second.caption];
  project.transcript!.tokens = [...first.tokens, ...second.tokens];
  project.transcript!.segments = structuredClone(project.captions);
  project.transcript!.fullText = `${first.caption.text} ${second.caption.text}`;
});

const project = () => state.projects[0] as unknown as CaptionProject;
const first = () => project().captions.find((caption) => caption.id === 'c1')!;

async function openTiming(page: Page, words = true) {
  await openProject(page);
  await page.getByRole('button', { name: /^Fine timing$/i }).click();
  await expect(page.locator('.fine-timing')).toBeVisible();
  await expect(page.locator('.waveform-loading')).toHaveCount(0);
  if (words) await page.getByRole('button', { name: 'Word timing', exact: true }).click();
}

async function selectWord(page: Page, index: number, text: string) {
  await page.getByRole('button', { name: `Word ${index}: ${text}`, exact: true }).click();
}

test('caption moves stop at the next caption and translate owned words exactly once', async ({ page }) => {
  await openTiming(page, false);
  await page.getByLabel('Timing nudge step').selectOption('100');
  const later = page.getByRole('button', { name: 'Move later', exact: true });
  for (const end of ['00:02.600', '00:02.700', '00:02.800']) {
    await expect(later).toBeEnabled();
    await later.click();
    await expect(page.getByLabel('Fine timing end', { exact: true })).toHaveValue(end);
  }
  await expect(later).toBeDisabled();
  await expect.poll(() => first().endMs).toBe(2800);
  expect(first().startMs).toBe(500);
  expect(first().wordTiming!.words[0].startMs).toBe(500);
  expect(first().wordTiming!.words[3].startMs).toBe(1850);
  expect(project().captions[1].startMs).toBe(2800);
  await page.locator('.timing-options > summary').click();
  await page.getByLabel('Allow overlaps', { exact: true }).check();
  await expect(later).toBeEnabled();
  await later.click();
  await expect.poll(() => first().endMs).toBe(2900);
  await expect(page.locator('.fine-timing')).toContainText('This caption overlaps another.');
});

test('shared edge edits and undo keep both neighbors in one transaction', async ({ page }) => {
  await openTiming(page, false);
  await page.locator('.timing-options > summary').click();
  await page.getByLabel('Move adjoining edge too', { exact: true }).check();
  await page.getByRole('button', { name: 'Move end later by 50 milliseconds', exact: true }).click();
  await expect.poll(() => first().endMs).toBe(2550);
  expect(project().captions[1].startMs).toBe(2550);
  expect(first().wordTiming!.words[4].endMs).toBe(2500);
  expect(project().captions[1].wordTiming!.words[0].startMs).toBe(2800);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => first().endMs).toBe(2500);
  expect(project().captions[1].startMs).toBe(2800);
});

test('individual word nudge changes only that word and is undoable after saving', async ({ page }) => {
  await openTiming(page);
  await selectWord(page, 4, 'very');
  await page.getByRole('button', { name: 'Move word earlier', exact: true }).click();
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1500);
  expect(first().wordTiming!.words[3].endMs).toBe(1700);
  expect(first().wordTiming!.words[2].endMs).toBe(1250);
  expect(first().wordTiming!.words[4].startMs).toBe(2000);
  expect([first().startMs, first().endMs, first().text]).toEqual([200, 2500, 'I love you very much']);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1550);
});

test('word dragging commits on release and Escape cancels the local preview', async ({ page }) => {
  await openTiming(page);
  await page.getByRole('button', { name: 'Full clip', exact: true }).click();
  const canvas = page.locator('.waveform-data-canvas');
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  const x = (ms: number) => box.x + ms / 4000 * box.width;
  await page.mouse.move(x(1550), box.y + 116);
  await page.mouse.down();
  await page.mouse.move(x(1450), box.y + 116, { steps: 4 });
  expect(first().wordTiming!.words[3].startMs).toBe(1550);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('.fine-timing')).toBeVisible();
  expect(first().wordTiming!.words[3].startMs).toBe(1550);
  await page.mouse.move(x(1550), box.y + 116);
  await page.mouse.down();
  await page.mouse.move(x(1450), box.y + 116, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1450);
  expect(first().wordTiming!.words[3].endMs).toBe(1750);
});

for (const action of ['drag', 'start', 'end'] as const) {
  test(`a stranded word can be repaired by ${action} without moving its neighbor or caption`, async ({ page }) => {
    const stranded = makeCue('c1', 'កម្ពុជា ខ្មែរ', 600, 850, [200, 750], [600, 850]);
    stranded.caption.wordTiming!.words[0].needsReview = true;
    project().captions[0] = stranded.caption;
    const before = structuredClone(first());
    await openTiming(page);
    await selectWord(page, 1, 'កម្ពុជា');
    await expect(page.getByRole('button', { name: 'Adjust timing first', exact: true })).toBeDisabled();
    if (action === 'drag') {
      await page.getByRole('button', { name: 'Full clip', exact: true }).click();
      const canvas = page.locator('.waveform-data-canvas');
      await canvas.scrollIntoViewIfNeeded();
      const box = (await canvas.boundingBox())!;
      const x = (ms: number) => box.x + ms / 4000 * box.width;
      await page.mouse.move(x(400), box.y + 116);
      await page.mouse.down();
      await page.mouse.move(x(700), box.y + 116, { steps: 4 });
      expect(first()).toEqual(before);
      await page.mouse.up();
    } else {
      const input = page.getByLabel(`Word ${action} time`, { exact: true });
      await input.fill(action === 'start' ? '0.630' : '0.700');
      await input.press('Enter');
      await expect(input).not.toHaveAttribute('aria-invalid', 'true');
    }
    await expect.poll(() => first().wordTiming!.words[0].source).toBe('manual');
    const word = first().wordTiming!.words[0];
    expect(word.startMs).toBeGreaterThanOrEqual(600);
    expect(word.endMs).toBeLessThanOrEqual(750);
    expect(word.endMs! - word.startMs!).toBeGreaterThanOrEqual(10);
    expect(first().wordTiming!.words[1]).toEqual(before.wordTiming!.words[1]);
    expect([first().startMs, first().endMs, first().text]).toEqual([before.startMs, before.endMs, before.text]);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => first()).toEqual(before);
    await page.getByRole('button', { name: 'Redo', exact: true }).click();
    await expect.poll(() => first().wordTiming!.words[0]).toEqual(word);
    if (action === 'drag') await page.screenshot({ path: 'test-results/word-timing-stranded-repaired.png', fullPage: true });
  });
}

test('corrected spelling keeps tentative timing until the user confirms that word', async ({ page }) => {
  project().captionAppearance = { ...project().captionAppearance!, highlightMode: 'word' };
  await openTiming(page);
  await page.getByLabel('Caption 1 text', { exact: true }).fill('I love you really much');
  await selectWord(page, 4, 'really');
  await expect.poll(() => first().wordTiming!.words[3].needsReview).toBe(true);
  expect(first().wordTiming!.words[0].startMs).toBe(200);
  expect(first().wordTiming!.words[3].startMs).toBe(1550);
  await expect(page.locator('.word-timing-panel')).toContainText('Word highlighting stays off until every word has usable timing.');
  await page.getByRole('button', { name: 'Confirm this word', exact: true }).click();
  await expect.poll(() => first().wordTiming!.words[3].source).toBe('manual');
  expect(first().wordTiming!.words[3].needsReview).not.toBe(true);
  await expect(page.locator('.timing-mode-switch')).toContainText('Timing ready');
});

test('an inserted word starts untimed and can be assigned without stretching other words', async ({ page }) => {
  await openTiming(page);
  await page.getByLabel('Caption 1 text', { exact: true }).fill('I love you so very much');
  await selectWord(page, 4, 'so');
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(null);
  await page.getByLabel('Word start time', { exact: true }).fill('1.300');
  await page.getByLabel('Word start time', { exact: true }).press('Enter');
  await page.getByLabel('Word end time', { exact: true }).fill('1.500');
  await page.getByLabel('Word end time', { exact: true }).press('Enter');
  expect(first().wordTiming!.words[3].startMs).toBe(null);
  await page.getByRole('button', { name: 'Apply word timing', exact: true }).click();
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1300);
  expect(first().wordTiming!.words[4].startMs).toBe(1550);
  expect(first().wordTiming!.words[2].endMs).toBe(1250);
});

test('equal-time word selection clears an invalid draft and exposes review status accessibly', async ({ page }) => {
  // Equal ends leave each word a possible repair interval. Equal starts would
  // deliberately activate the separately tested no-room guard on the first word.
  first().wordTiming!.words[0].endMs = 850;
  first().wordTiming!.words[1].needsReview = true;
  await openTiming(page);
  await selectWord(page, 1, 'I');
  const end = page.getByLabel('Word end time', { exact: true });
  await end.fill('00:');
  await selectWord(page, 2, 'love');
  await expect(end).toHaveValue('00:00.850');
  await expect(end).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('button', { name: 'Word 2: love', exact: true })).toHaveAccessibleDescription('Needs review');
  await expect(page.getByRole('button', { name: 'Word 4: very', exact: true })).toHaveAccessibleDescription('');
  expect(first().wordTiming!.words[1].endMs).toBe(850);
});

test('an untimed word with no available gap explains recovery and becomes editable after making room', async ({ page }) => {
  state.native = true;
  first().wordTiming!.words[3].startMs = 1250;
  await openTiming(page);
  await page.getByLabel('Caption 1 text', { exact: true }).fill('I love you so very much');
  await selectWord(page, 4, 'so');
  await expect(page.locator('.word-timing-panel')).toContainText('No space between word boundaries.');
  await expect(page.getByLabel('Word start time', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Apply word timing', exact: true })).toBeDisabled();
  await page.locator('.word-timing-selected').scrollIntoViewIfNeeded();
  await expect(page.locator('.media-stage')).toBeInViewport();
  await page.screenshot({ path: 'test-results/word-timing-no-room-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const guidance = page.locator('.word-timing-selected [role="status"]');
  await guidance.evaluate((element) => element.scrollIntoView({ block: 'end' }));
  const playerBox = (await page.locator('.media-stage').boundingBox())!;
  const guidanceBox = (await guidance.boundingBox())!;
  expect(guidanceBox.y).toBeGreaterThanOrEqual(playerBox.y + playerBox.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/word-timing-no-room-mobile.png' });
  await selectWord(page, 5, 'very');
  await page.getByRole('button', { name: 'Move word start later', exact: true }).click();
  await selectWord(page, 4, 'so');
  await expect(page.getByLabel('Word start time', { exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Apply word timing', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Apply word timing', exact: true }).click();
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1250);
  expect(first().wordTiming!.words[3].endMs).toBe(1300);
  expect(first().wordTiming!.words[2].endMs).toBe(1250);
  expect(first().wordTiming!.words[4].startMs).toBe(1300);
});

test('local sync applies ready timing with approval intact and participates in undo', async ({ page }) => {
  await page.route('**/api/projects/landscape/caption-word-timing', async (route) => {
    const { caption } = route.request().postDataJSON() as { caption: CaptionSegment };
    const wordTiming = structuredClone(caption.wordTiming!);
    wordTiming.words[3] = { ...wordTiming.words[3], startMs: 1450, endMs: 1700 };
    await route.fulfill({ json: { basis: caption, wordTiming } });
  });
  await openTiming(page);
  await page.getByRole('button', { name: 'Sync words', exact: true }).click();
  await expect(page.getByText('Word timing applied. Replay to check it.', { exact: true })).toBeVisible();
  await selectWord(page, 4, 'very');
  await expect(page.getByLabel('Word start time', { exact: true })).toHaveValue('00:01.450');
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1450);
  expect(first().approved).toBe(true);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1550);
});

test('a suggested shared caption repair previews, applies, and undoes both captions together', async ({ page }, testInfo) => {
  const [left, target] = project().captions;
  target.wordTiming!.words[0] = { ...target.wordTiming!.words[0], source: 'estimated', needsReview: true };
  const before = structuredClone([left, target]);
  const leftTrack = structuredClone(left.wordTiming!);
  leftTrack.words.at(-1)!.endMs = 2450;
  const targetTrack = structuredClone(target.wordTiming!);
  targetTrack.words[0] = { ...targetTrack.words[0], startMs: 2450, source: 'aligned', needsReview: undefined };
  const after = [
    { ...left, endMs: 2450, wordTiming: leftTrack, approved: false },
    { ...target, startMs: 2450, wordTiming: targetTrack, approved: false },
  ];
  await page.route('**/api/projects/landscape/caption-word-timing', async (route) => {
    const body = route.request().postDataJSON() as { caption: CaptionSegment; suggestEdges?: boolean };
    expect(body.suggestEdges).toBe(true);
    expect(body.caption.id).toBe(target.id);
    await route.fulfill({ json: { basis: body.caption, wordTiming: target.wordTiming, edgeRepair: { before, after, guards: [] } } });
  });

  await openTiming(page);
  await page.getByRole('button', { name: 'Next caption', exact: true }).click();
  await page.getByRole('button', { name: 'Sync words', exact: true }).click();
  const proposal = page.getByRole('region', { name: 'Suggested caption timing' });
  await expect(proposal).toContainText('00:02.450');
  await expect(proposal).toContainText('Applying clears Review approval on 2 captions.');
  const diagram = proposal.locator('.timing-repair-diagram');
  await expect(diagram.locator('li strong')).toHaveText(['Previous caption', 'Selected caption']);
  await expect(diagram.locator('li small')).toHaveText(['End 00:02.500 → 00:02.450 (−50 ms)', 'Start 00:02.800 → 00:02.450 (−350 ms)']);
  const markers = diagram.locator('.repair-marker');
  expect(Math.abs((await markers.first().boundingBox())!.x - (await markers.last().boundingBox())!.x)).toBeLessThan(1);
  await expect(diagram.getByRole('button')).toHaveCount(0);
  expect(project().captions).toEqual(before);
  await proposal.getByRole('button', { name: 'Play suggestion', exact: true }).click();
  await expect.poll(() => page.locator('video').evaluate((media: HTMLVideoElement) => media.currentTime)).toBeLessThan(2);
  expect(project().captions).toEqual(before);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();

  await proposal.screenshot({ path: testInfo.outputPath('suggested-caption-timing.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  const apply = proposal.getByRole('button', { name: 'Apply timing repair', exact: true });
  await expect(apply).toBeEnabled();
  expect(await proposal.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await proposal.evaluate((element) => element.scrollIntoView({ block: 'end' }));
  await expect.poll(() => apply.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  })).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('suggested-caption-timing-mobile.png'), animations: 'disabled' });
  await apply.click();
  await expect(proposal).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sync words', exact: true })).toBeFocused();
  await expect.poll(() => project().captions.map((cue) => [cue.startMs, cue.endMs, cue.approved])).toEqual([
    [200, 2450, false], [2450, 3600, false],
  ]);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => project().captions).toEqual(before);
});

test('Khmer repair preview shows both selected edges and their next neighbor on a phone', async ({ page }, info) => {
  state.profile.preferences.interfaceLanguage = 'km';
  const left = makeCue('c1', 'យើង ទៅ', 200, 500, [200, 350], [320, 500]);
  const right = makeCue('c2', 'Next caption', 500, 2000, [500, 1400], [1000, 2000]);
  const before = [left.caption, right.caption];
  project().captions = structuredClone(before);
  project().transcript!.tokens = [...left.tokens, ...right.tokens];
  project().transcript!.segments = structuredClone(before);
  project().transcript!.fullText = before.map(cue => cue.text).join(' ');
  const target = makeCue('c1', left.caption.text, 120, 560, [120, 510], [180, 540]).caption;
  const neighbor = makeCue('c2', right.caption.text, 560, 2000, [580, 1400], [1000, 2000]).caption;
  target.approved = neighbor.approved = false;
  await page.route('**/api/projects/landscape/caption-word-timing', route => route.fulfill({
    json: { basis: before[0], wordTiming: target.wordTiming, edgeRepair: { before, after: [neighbor, target], guards: [] } },
  }));
  await page.setViewportSize({ width: 320, height: 844 });
  await openProject(page);
  for (const key of ['workspace.fineTiming', 'timing.waveform.wordTiming', 'timing.words.sync'] as const) {
    await page.getByRole('button', { name: translate('km', key), exact: true }).click();
  }
  const diagram = page.locator('.timing-repair-diagram');
  await expect(diagram.locator('li strong')).toHaveText([
    translate('km', 'timing.words.repairSelectedCaption'), translate('km', 'timing.waveform.nextCaption'),
  ]);
  const change = (edge: 'timing.start' | 'timing.end', before: string, after: string, delta: string) =>
    translate('km', 'timing.words.repairEdgeChange', { edge: translate('km', edge), before, after, delta });
  await expect(diagram.locator('li small')).toHaveText([
    change('timing.start', '00:00.200', '00:00.120', '−80'), change('timing.end', '00:00.500', '00:00.560', '+60'),
    change('timing.start', '00:00.500', '00:00.560', '+60'),
  ]);
  await expect(diagram.locator('.repair-marker')).toHaveCount(3);
  expect(await diagram.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(project().captions).toEqual(before);
  await diagram.evaluate(el => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
  await expect.poll(() => diagram.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return [rect.top + 4, rect.bottom - 4].every(y => el.contains(document.elementFromPoint(rect.x + rect.width / 2, y)));
  })).toBe(true);
  await diagram.screenshot({ path: info.outputPath('timing-repair-khmer-320.png') });
});

test('opening unresolved word timing selects the issue without repeating the sync', async ({ page }) => {
  let requests = 0;
  first().wordTiming!.words[3].needsReview = true;
  await page.route('**/api/projects/landscape/caption-word-timing', async (route) => {
    requests += 1;
    const { caption } = route.request().postDataJSON() as { caption: CaptionSegment };
    const wordTiming = structuredClone(caption.wordTiming!);
    wordTiming.words[0] = { ...wordTiming.words[0] };
    delete wordTiming.words[0].needsReview;
    await route.fulfill({ json: { basis: caption, wordTiming } });
  });

  const before = structuredClone(first().wordTiming);
  await openTiming(page);
  await expect(page.getByLabel('Word start time', { exact: true })).toHaveValue('00:01.550');
  await expect(page.getByRole('button', { name: 'Sync words', exact: true })).toBeEnabled();
  expect(first().wordTiming).toEqual(before);
  expect(requests).toBe(0);
});

test('a tentative sync preview can be closed while keeping existing word timing', async ({ page }) => {
  await page.route('**/api/projects/landscape/caption-word-timing', async (route) => {
    const { caption } = route.request().postDataJSON() as { caption: CaptionSegment };
    const wordTiming = structuredClone(caption.wordTiming!);
    wordTiming.words[0].needsReview = true;
    await route.fulfill({ json: { basis: caption, wordTiming } });
  });
  await openTiming(page);
  const original = structuredClone(first().wordTiming);
  const start = page.getByLabel('Word start time', { exact: true });
  await start.fill('00:');
  await page.getByRole('button', { name: 'Sync words', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Use tentative timing', exact: true })).toBeVisible();
  await expect(start).toBeDisabled();
  await expect(start).toHaveValue('00:00.200');
  await expect(start).not.toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('button', { name: 'Close preview', exact: true }).click();
  await expect(start).toBeEnabled();
  await expect(start).toHaveValue('00:00.200');
  expect(first().wordTiming).toEqual(original);
});

test('a newer word edit invalidates a local-sync response without losing the edit', async ({ page }) => {
  let release!: () => void;
  let requested = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/projects/landscape/caption-word-timing', async (route) => {
    const { caption } = route.request().postDataJSON() as { caption: CaptionSegment };
    requested = true;
    await gate;
    await route.fulfill({ json: { basis: caption, wordTiming: caption.wordTiming } });
  });
  try {
    await openTiming(page);
    await selectWord(page, 4, 'very');
    await page.getByRole('button', { name: 'Sync words', exact: true }).click();
    await expect.poll(() => requested).toBe(true);
    await page.getByRole('button', { name: 'Move word earlier', exact: true }).click();
    release();
    await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1500);
    await expect(page.getByRole('button', { name: 'Use tentative timing', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sync words', exact: true })).toBeEnabled();
  } finally { release?.(); }
});

test('timing locks disable word changes and sync while leaving playback available', async ({ page }) => {
  first().timingLocked = true;
  await openTiming(page);
  await expect(page.getByLabel('Word start time', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Sync words', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Move word later', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Hear word', exact: true })).toBeEnabled();
});

test('an older multi-caption project hydrates only its exact owned word windows', async ({ page }) => {
  delete first().wordTiming;
  delete project().captions[1].wordTiming;
  await openTiming(page);
  await expect(page.getByRole('button', { name: 'Word 4: very', exact: true })).toBeVisible();
  await expect(page.locator('.timing-mode-switch')).toContainText('Timing ready');
  await page.getByRole('button', { name: 'Next caption', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Word 1: Next', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Word 4: very', exact: true })).toHaveCount(0);
});

test('temporary Khmer composition does not destroy the original word timings', async ({ page }) => {
  const khmer = makeCue('c1', 'ខ្មែរ AI', 200, 2500, [200, 1100], [900, 1700]);
  project().captions[0] = khmer.caption;
  project().transcript!.tokens = khmer.tokens;
  const original = structuredClone(khmer.caption.wordTiming);
  await openTiming(page);
  const text = page.getByLabel('Caption 1 text', { exact: true });
  await text.focus();
  await text.dispatchEvent('compositionstart');
  await text.fill('ខ្ AI');
  await text.fill('ខ្មែរ AI');
  await text.dispatchEvent('compositionend');
  await page.getByRole('button', { name: 'Word timing', exact: true }).click();
  await expect.poll(() => first().wordTiming).toEqual(original);
  await expect(page.locator('.timing-mode-switch')).toContainText('Timing ready');
});

test('word timing opens the highlight control without enabling it and returns after the explicit edit', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 667 });
  await stubHighlightRoutes(page, project());
  await openTiming(page);
  await page.getByRole('button', { name: 'Word highlighting settings', exact: true }).press('Enter');
  const toggle = page.getByRole('button', { name: 'Highlight spoken word', exact: true });
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Back to Home' })).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.appearance-word-details > summary')).toBeInViewport({ ratio: 1 });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect.poll(() => project().captionAppearance?.highlightMode).toBe('word');
  await expect(page.getByRole('region', { name: 'Word highlight results' })).toContainText('Highlighting 2 captions');
  await page.getByRole('button', { name: 'Edit word timing', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Word timing', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.word-timing-panel')).toBeVisible();
});

test('audio projects offer word timing without linking to an empty video appearance workspace', async ({ page }) => {
  project().media = { ...project().media, filename: 'speech.wav', originalName: 'speech.wav', mimeType: 'audio/wav', url: '/media/speech.wav' };
  await page.route('**/media/speech.wav', (route) => route.fulfill({ contentType: 'audio/wav', body: createSyntheticWav(4, 440) }));
  await page.goto('/');
  await page.getByRole('button', { name: /Audit landscape/ }).click();
  await expect(page.locator('.media-stage audio')).toBeVisible();
  await page.getByRole('button', { name: 'Fine timing', exact: true }).click();
  await page.getByRole('button', { name: 'Word timing', exact: true }).click();
  const controls = page.getByRole('group', { name: 'Word timing controls', exact: true });
  await expect(controls.getByRole('button', { name: 'Edit caption text', exact: true })).toBeVisible();
  await expect(controls.getByRole('button', { name: /highlight/i })).toHaveCount(0);
  await expect(controls.getByRole('button', { name: 'Sync words', exact: true })).toBeEnabled();
});

test('Apply counts spoken cues and preserves legacy export guidance', async ({ page }) => {
  const saved = project();
  saved.captionAppearance = { ...saved.captionAppearance!, highlightMode: 'word' };
  saved.captions.push(
    { id: 'punctuation', text: '...', startMs: 3600, endMs: 3700 },
    { id: 'format-only', text: '\u200B', startMs: 3700, endMs: 3800 },
    { id: 'space-only', text: ' ', startMs: 3800, endMs: 3900 },
  );
  await openProject(page);
  await page.getByRole('button', { name: /^Appearance$/i }).click();
  await expect(page.getByRole('region', { name: 'Word highlight results' })).toContainText('Highlighting 2 captions');

  const whitespaceRow = page.locator('[data-caption-id="space-only"]');
  await whitespaceRow.getByRole('textbox', { name: 'Caption 5 text' }).click();
  await expect(whitespaceRow.getByRole('button', { name: 'Review word timing' })).toBeVisible();

  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.locator('.export-warnings')).toContainText('2 captions will remain plain because word timing needs review.');
  await page.getByRole('button', { name: /Captions file/ }).click();
  const advanced = page.getByText('Advanced caption formats', { exact: false }).filter({ has: page.getByText('For compatible editors and backups') });
  await advanced.click();
  await expect(page.locator('.handoff-word-readiness')).toContainText('2 of 4 captions with text ready for word-timed export.');
});

test('marked group and partial timing show visual readiness without promoting group word export', async ({ page }) => {
  const saved = project();
  saved.captionAppearance = { ...saved.captionAppearance!, highlightMode: 'word' };
  const [partial, grouped] = saved.captions;
  const partialWords = partial.wordTiming!.words.map((word) => ({ ...word, method: 'kfa' as const }));
  const { method: _method, ...unsupported } = partialWords[2];
  partial.wordTiming = {
    version: 1, evidence: 2, text: partial.text,
    words: [partialWords[0], partialWords[1], {
      ...unsupported, source: 'estimated', startMs: null, endMs: null, needsReview: true, issue: 'no-fit',
    }, ...partialWords.slice(3)],
  };
  const [start, end] = grouped.wordTiming!.words;
  grouped.wordTiming = {
    version: 1, evidence: 2, text: grouped.text,
    words: [{
      ...start, endOffset: end.endOffset, endMs: end.endMs, source: 'aligned', method: 'kfa-group',
      members: [[start.startOffset, start.endOffset], [end.startOffset, end.endOffset]],
    }],
  };
  saved.captions.push({
    id: 'marked-punctuation', text: '...', startMs: 3600, endMs: 3800,
    wordTiming: { version: 1, evidence: 2, text: '...', words: [] },
  });

  await openProject(page);
  await page.getByRole('button', { name: /^Appearance$/i }).click();
  await expect(page.getByRole('region', { name: 'Word highlight results' })).toContainText('1 with words lit together · 1 partly');
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.locator('.export-warnings')).toContainText('Words without usable timing keep the normal color in 1 caption.');
  await page.getByRole('button', { name: /Captions file/ }).click();
  await page.locator('summary').filter({ hasText: 'Advanced caption formats' }).click();
  await expect(page.locator('.handoff-word-readiness')).toContainText('0 of 3 captions with text ready for word-timed export.');
  await expect(page.locator('.handoff-word-readiness')).toContainText('1 of 2 spoken captions have full word highlighting.');
});

test('native preview changes paint when seeking between words and restores plain text during a gap', async ({ page }) => {
  state.native = true;
  project().captionAppearance = { ...project().captionAppearance!, highlightMode: 'word', highlightColor: '#D7FF4F' };
  await openProject(page);
  const seek = async (seconds: number) => {
    await page.locator('video').evaluate((video: HTMLVideoElement, value) => { video.pause(); video.currentTime = value; video.dispatchEvent(new Event('timeupdate')); }, seconds);
    await expect(page.locator('.native-caption-surface')).toHaveAttribute('data-preview-mode', 'exact');
    await expect(page.locator('.native-caption-image')).toBeVisible();
  };
  await seek(.3);
  const firstPaint = await page.locator('.native-caption-image').getAttribute('src');
  await seek(1.6);
  await expect.poll(() => page.locator('.native-caption-image').getAttribute('src')).not.toBe(firstPaint);
  const fourthPaint = await page.locator('.native-caption-image').getAttribute('src');
  await seek(1.9);
  await expect.poll(() => page.locator('.native-caption-image').getAttribute('src')).not.toBe(fourthPaint);
  await seek(.3);
  await expect.poll(() => page.locator('.native-caption-image').getAttribute('src')).toBe(firstPaint);
});

test('word controls fit a narrow screen with labeled touch targets', async ({ page }) => {
  state.native = true;
  await page.setViewportSize({ width: 390, height: 844 });
  await openTiming(page);
  await selectWord(page, 4, 'very');
  await page.getByLabel('Word start time', { exact: true }).scrollIntoViewIfNeeded();
  await expect(page.locator('.media-stage')).toBeInViewport();
  const mediaBox = (await page.locator('.media-stage').boundingBox())!;
  const timeBox = (await page.getByLabel('Word start time', { exact: true }).boundingBox())!;
  expect(timeBox.y).toBeGreaterThanOrEqual(mediaBox.y + mediaBox.height);
  const heights = await page.locator('.word-timing-panel button:visible').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
  expect(heights.every((height) => height >= 44)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/word-timing-mobile.png', fullPage: true });
});

test('desktop word editing keeps playback visible and retains saved timing on reopen', async ({ page }) => {
  state.native = true;
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openTiming(page);
  await selectWord(page, 4, 'very');
  await page.getByRole('button', { name: 'Move word earlier', exact: true }).click();
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1500);
  await page.getByLabel('Word start time', { exact: true }).scrollIntoViewIfNeeded();
  await expect(page.locator('.media-stage')).toBeInViewport();
  await page.screenshot({ path: 'test-results/word-timing-desktop.png', fullPage: true });
  await page.getByRole('button', { name: /^Fine timing$/i }).click();
  await page.getByRole('button', { name: /^Fine timing$/i }).click();
  await page.getByRole('button', { name: 'Word timing', exact: true }).click();
  await selectWord(page, 4, 'very');
  await expect(page.getByLabel('Word start time', { exact: true })).toHaveValue('00:01.500');
});

test('word time entry displays the same 10 ms value that is saved', async ({ page }) => {
  await openTiming(page);
  await selectWord(page, 4, 'very');
  const start = page.getByLabel('Word start time', { exact: true });
  await start.fill('1.503');
  await start.press('Enter');
  await expect(start).toHaveValue('00:01.500');
  await expect.poll(() => first().wordTiming!.words[3].startMs).toBe(1500);
  await start.press('Escape');
  await expect(start).toHaveValue('00:01.500');
});

test('Review protects a hidden approved neighbor until both captions are visible for merging', async ({ page }) => {
  first().approved = false;
  first().timingQuality = 'low';
  project().captions.push({ id: 'last-flag', text: 'Check the last caption', startMs: 3650, endMs: 3950, timingQuality: 'low' });
  const before = structuredClone(project().captions);
  await openProject(page);
  await page.locator('.stage-rail').getByRole('button', { name: /^Review/ }).click();
  await expect(page.locator('[data-caption-id="c2"]')).toHaveCount(0);
  await expect(page.getByLabel('Caption 3 text', { exact: true })).toBeVisible();
  const more = page.getByLabel('More actions for caption 1', { exact: true });
  await more.press('ArrowDown');
  const merge = page.getByRole('menuitem', { name: /^Merge with next/i });
  await expect(merge).toBeDisabled();
  await expect(merge).toContainText(/caption 2/i);
  await expect(merge).toContainText(/Show all captions/i);
  await page.keyboard.press('Escape');
  expect(project().captions).toEqual(before);
  const review = page.getByRole('complementary', { name: 'Review workspace', exact: true });
  await review.locator('summary').filter({ hasText: 'More review options' }).click();
  await review.getByRole('button', { name: 'Show all captions', exact: true }).click();
  await expect(page.getByLabel('Caption 2 text', { exact: true })).toHaveValue(before[1].text);
  await more.press('ArrowDown');
  await merge.press('Enter');
  await expect.poll(() => project().captions.length).toBe(2);
  expect(project().captions[0].text).toBe(before[0].text + ' ' + before[1].text);
  expect(project().captions[1]).toEqual(before[2]);
});

test('splitting and merging preserve complete owned words and their timing', async ({ page }) => {
  await openProject(page);
  const originalWords = structuredClone(first().wordTiming!.words);
  await page.getByLabel('More actions for caption 1', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Split caption', exact: true }).click();
  await expect.poll(() => project().captions.length).toBe(3);
  const split = project().captions.slice(0, 2);
  expect(`${split[0].text} ${split[1].text}`).toBe('I love you very much');
  expect(split.flatMap((caption) => caption.wordTiming!.words).map(({ id, startMs, endMs }) => ({ id, startMs, endMs })))
    .toEqual(originalWords.map(({ id, startMs, endMs }) => ({ id, startMs, endMs })));
  await page.getByLabel('More actions for caption 1', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Merge with next', exact: true }).click();
  await expect.poll(() => project().captions.length).toBe(2);
  expect(project().captions[0].wordTiming!.words).toEqual(originalWords);
});

test('a corrected legacy project cannot reattach old word timings on reopen', async ({ page }) => {
  delete first().wordTiming;
  first().text = 'I love you really much';
  await openTiming(page);
  await expect(page.locator('.word-timing-panel')).toContainText('No editable word timings');
  await expect(page.getByRole('button', { name: 'Word 4: very', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Set words manually', exact: true })).toBeEnabled();
});

test('merging nested captions preserves the longer caption and all original word intervals', async ({ page }) => {
  const nested = makeCue('c2', 'Next caption', 1000, 1500, [1000, 1300], [1200, 1450]);
  project().captions[1] = nested.caption;
  const originalWords = project().captions.flatMap((caption) => caption.wordTiming!.words.map(({ id, startMs, endMs }) => ({ id, startMs, endMs })));
  await openProject(page);
  await page.getByLabel('More actions for caption 1', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Merge with next', exact: true }).click();
  await expect.poll(() => project().captions.length).toBe(1);
  const merged = project().captions[0];
  expect([merged.startMs, merged.endMs]).toEqual([200, 2500]);
  expect(merged.wordTiming!.words.map(({ id, startMs, endMs }) => ({ id, startMs, endMs }))).toEqual(originalWords);
});
