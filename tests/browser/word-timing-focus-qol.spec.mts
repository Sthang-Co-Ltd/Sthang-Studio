import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { buildCaptionWordTiming, type CaptionProject, type CaptionSegment, type TimedToken } from '../../packages/shared/src/index.js';
import { km } from '../../apps/web/src/i18n/messages/km/index.js';
import { cleanFixtures, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';
import { closeOwnedBrowserContext } from './owned-browser-routes.mjs';

const test = base.extend({
  context: async ({ context }, use) => { await use(context); await closeOwnedBrowserContext(context); },
});
test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);
let state: FixtureState;
const project = () => state.projects[0] as unknown as CaptionProject;
const first = () => project().captions[0];

function cue(id: string, text: string, startMs: number, endMs: number, starts: number[], ends: number[]) {
  const tokens: TimedToken[] = text.split(' ').map((word, index) => ({
    id: `${id}-w${index}`, text: word, startMs: starts[index], endMs: ends[index], spaceBefore: index > 0,
    timingSource: 'stt', confidence: .99, alignmentScore: .99,
  }));
  const caption: CaptionSegment = { id, text, startMs, endMs, timingSource: 'stt', timingQuality: 'high', approved: true };
  caption.wordTiming = buildCaptionWordTiming(caption, tokens);
  return { caption, tokens };
}
test.beforeEach(async ({ page }) => {
  state = await installFixture(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const left = cue('c1', 'I love you very much', 200, 2500, [200, 600, 1000, 1550, 2000], [450, 850, 1250, 1750, 2500]);
  const right = cue('c2', 'Next caption', 2800, 3600, [2800, 3200], [3100, 3500]);
  project().captions = [left.caption, right.caption];
  project().transcript!.tokens = [...left.tokens, ...right.tokens];
  project().transcript!.segments = structuredClone(project().captions);
  project().transcript!.fullText = `${left.caption.text} ${right.caption.text}`;
});
async function openTiming(page: Page) {
  await openProject(page);
  const khmer = state.profile.preferences.interfaceLanguage === 'km';
  await page.getByRole('button', { name: khmer ? km.workspace.fineTiming : 'Fine timing', exact: true }).click();
  await expect(page.locator('.waveform-loading')).toHaveCount(0);
  await page.getByRole('button', { name: khmer ? km.timing.waveform.wordTiming : 'Word timing', exact: true }).click();
  await expect(page.getByRole('group', { name: khmer ? km.timing.words.controls : 'Word timing controls', exact: true })).toBeVisible();
  await page.evaluate(() => { (window as any).__wordFocusNodes = [document.querySelector('video'), document.querySelector('.caption-list')]; });
}
async function activate(page: Page, name: string) {
  const button = page.getByRole('button', { name, exact: true });
  await button.focus();
  await button.press('Enter');
}
async function expectNodes(page: Page) {
  expect(await page.evaluate(() => (window as any).__wordFocusNodes.every((node: Element, index: number) => node === document.querySelector(index ? '.caption-list' : 'video')))).toBe(true);
}
async function expectUncovered(target: Locator) {
  await expect.poll(() => target.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const points = [rect.top + 2, rect.top + rect.height / 2, rect.bottom - 2];
    return rect.top >= 0 && rect.bottom <= innerHeight && points.every((y) => {
      const hit = document.elementFromPoint(rect.left + rect.width / 2, y);
      return hit === node || (hit !== null && node.contains(hit));
    });
  })).toBe(true);
}
test('Edit word timing focuses the selected caption’s visible controls on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 844 });
  await openProject(page);
  await page.getByLabel('More actions for caption 1', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Edit word timing', exact: true }).press('Enter');
  const sync = page.getByRole('group', { name: 'Word timing controls', exact: true }).getByRole('button', { name: 'Sync words', exact: true });
  await expect(sync).toBeFocused();
  await expectUncovered(sync);
  await expect(page.getByLabel('Caption 1 text', { exact: true })).toHaveValue(first().text);
});

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

for (const width of [1440, 390]) {
  test(`manual word creation and application keep the selected word focused at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    first().text = 'I love you really much';
    delete first().wordTiming;
    const before = structuredClone(first());
    await openTiming(page);
    await activate(page, 'Set words manually');
    const word = page.getByRole('button', { name: 'Word 1: I', exact: true });
    await expect(word).toBeFocused();
    await expectUncovered(word);
    await expect.poll(() => first().wordTiming?.words[0].startMs).toBe(null);
    const end = page.getByLabel('Word end time', { exact: true });
    await end.fill('0.450');
    await end.press('Enter');
    await activate(page, 'Apply word timing');
    await expect(word).toBeFocused();
    await expectUncovered(word);
    await expect.poll(() => first().wordTiming?.words[0].source).toBe('manual');
    expect(first().wordTiming!.words[0].startMs).toBe(200);
    expect(first().wordTiming!.words[0].endMs).toBe(450);
    expect(first().wordTiming!.words.slice(1).every((item) => item.startMs === null && item.endMs === null)).toBe(true);
    expect([first().text, first().startMs, first().endMs, first().approved]).toEqual([before.text, before.startMs, before.endMs, before.approved]);
    await expectNodes(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`word-action-focus-${width}.png`), animations: 'disabled' });
    await activate(page, 'Undo');
    await expect.poll(() => first().wordTiming?.words[0].startMs).toBe(null);
  });
}

test('confirming a word that needs review keeps it selected and remains undoable', async ({ page }) => {
  first().wordTiming!.words[3].needsReview = true;
  const before = structuredClone(first());
  await openTiming(page);
  const word = page.getByRole('button', { name: 'Word 4: very', exact: true });
  await expect(word).toHaveAttribute('aria-pressed', 'true');
  await activate(page, 'Confirm this word');
  await expect(word).toBeFocused();
  await expect.poll(() => first().wordTiming!.words[3].source).toBe('manual');
  expect(first().wordTiming!.words[3].needsReview).not.toBe(true);
  expect(first().wordTiming!.words.filter((_, index) => index !== 3)).toEqual(before.wordTiming!.words.filter((_, index) => index !== 3));
  expect([first().text, first().startMs, first().endMs, first().approved]).toEqual([before.text, before.startMs, before.endMs, before.approved]);
  await activate(page, 'Undo');
  await expect.poll(() => first()).toEqual(before);
  await expectNodes(page);
});

for (const action of ['Close preview', 'Use tentative timing']) {
  test(`${action} returns to Sync words without losing the selected word`, async ({ page }) => {
    let calls = 0;
    await page.route('**/api/projects/landscape/caption-word-timing', async (route) => {
      calls++;
      const { caption } = route.request().postDataJSON() as { caption: CaptionSegment };
      const wordTiming = structuredClone(caption.wordTiming!);
      wordTiming.words[3].needsReview = true;
      await route.fulfill({ json: { basis: caption, wordTiming } });
    });
    const before = structuredClone(first().wordTiming);
    await openTiming(page);
    await activate(page, 'Word 4: very');
    await activate(page, 'Sync words');
    await expect(page.getByRole('button', { name: 'Use tentative timing', exact: true })).toBeVisible();
    await activate(page, action);
    await expect(page.getByRole('button', { name: 'Sync words', exact: true })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Word 4: very', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Close preview', exact: true })).toHaveCount(0);
    if (action === 'Close preview') expect(first().wordTiming).toEqual(before);
    else await expect.poll(() => first().wordTiming!.words[3].needsReview).toBe(true);
    expect(calls).toBe(1);
    await expectNodes(page);
  });
}

for (const width of [1440, 390]) test(`Cancel sync keeps keyboard continuity and ignores late responses at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const gate = deferred();
  const replied = deferred();
  let requested = false;
  await page.route('**/api/projects/landscape/caption-word-timing', async (route) => {
    const { caption } = route.request().postDataJSON() as { caption: CaptionSegment };
    requested = true;
    await gate.promise;
    try { await route.fulfill({ json: { basis: caption, wordTiming: caption.wordTiming } }); }
    finally { replied.release(); }
  });
  try {
    const before = structuredClone(first().wordTiming);
    await openTiming(page);
    await activate(page, 'Sync words');
    await expect.poll(() => requested).toBe(true);
    await activate(page, 'Cancel sync');
    await expect(page.getByRole('button', { name: 'Cancel sync', exact: true })).toHaveCount(0);
    const panel = page.getByRole('group', { name: 'Word timing controls', exact: true });
    const sync = page.getByRole('button', { name: 'Sync words', exact: true });
    // App clears its global busy state after the aborted request settles. The
    // explicit cancellation uses the named fallback and never moves focus twice.
    await expect(panel).toBeFocused();
    await expect(sync).toBeEnabled();
    await expect(panel).toBeFocused();
    await expectUncovered(panel.locator('.word-timing-head strong'));
    await page.screenshot({ path: info.outputPath(`word-cancel-focus-${width}.png`), animations: 'disabled' });
    await page.keyboard.press('Tab');
    await expect(sync).toBeFocused();
    const caption = page.getByLabel('Caption 1 text', { exact: true });
    await caption.fill('I love you very much today');
    gate.release();
    await replied.promise;
    await expect(caption).toBeFocused();
    await expect(caption).toHaveValue('I love you very much today');
    await expect(page.getByRole('button', { name: 'Use tentative timing', exact: true })).toHaveCount(0);
    expect(first().wordTiming?.words[0].startMs).toBe(before!.words[0].startMs);
    await expectNodes(page);
  } finally { gate.release(); }
});

test('the timing header keeps its tab sequence and playhead adjustments remain undoable', async ({ page }) => {
  await openTiming(page);
  const header = page.locator('.timing-header');
  const undo = header.getByRole('button', { name: 'Undo', exact: true });
  const next = header.getByRole('button', { name: 'Next caption', exact: true });
  const start = page.getByLabel('Word start time', { exact: true });
  const end = page.getByLabel('Word end time', { exact: true });
  await expectUncovered(start);
  await expectUncovered(end);
  await expectUncovered(page.getByRole('button', { name: 'Move word later', exact: true }));
  const nav = (await next.boundingBox())!;
  const history = (await undo.boundingBox())!;
  expect(history.x).toBeGreaterThan(nav.x + nav.width);
  expect(Math.abs(history.y - nav.y)).toBeLessThan(2);

  const disclosure = page.locator('.word-timing-options > summary');
  const setEnd = page.getByRole('button', { name: 'Set word end to playhead', exact: true });
  await expect(setEnd).toBeHidden();
  await disclosure.press('Enter');
  await page.getByLabel('Word nudge step', { exact: true }).selectOption('100');
  await expect(disclosure).toContainText('100 ms');
  await setEnd.click();
  await expect(end).toHaveValue('00:00.500');
  await next.focus();
  for (const control of [
    header.getByRole('button', { name: 'Replay caption' }), header.getByRole('button', { name: 'Stop' }),
    header.getByRole('checkbox', { name: 'Loop' }), undo,
  ]) {
    await page.keyboard.press('Tab');
    await expect(control).toBeFocused();
    await expectUncovered(control);
  }
  await undo.press('Enter');
  await expect(end).toHaveValue('00:00.450');
  const redo = header.getByRole('button', { name: 'Redo', exact: true });
  await expect(redo).toBeFocused();
  await redo.press('Enter');
  await expect(end).toHaveValue('00:00.500');
  await expect(undo).toBeFocused();
  await expect(page.locator('.word-timing-chips button').first()).toHaveAttribute('aria-pressed', 'true');
  const previous = header.getByRole('button', { name: 'Previous caption', exact: true });
  await next.press('Enter');
  await expect(previous).toBeFocused();
  await previous.press('Enter');
  await expect(next).toBeFocused();
  await expectNodes(page);
});

test('the docked playhead keeps focus when a waveform word brings its controls back into view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openTiming(page);
  const canvas = page.getByRole('slider', { name: 'Waveform playhead', exact: true });
  await page.getByRole('button', { name: 'Full clip', exact: true }).click();
  await page.locator('.word-timing-options summary').click();
  await page.getByLabel('Word nudge step', { exact: true }).scrollIntoViewIfNeeded();
  const word = page.locator('.word-timing-chips button').nth(1);
  const box = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: box.width * .18, y: 112 } });
  await expect(canvas).toBeFocused();
  await expect(word).toHaveAttribute('aria-pressed', 'true');
  await expectUncovered(word);
  await expectUncovered(page.getByLabel('Word start time', { exact: true }));
  await expectUncovered(page.getByLabel('Word end time', { exact: true }));
  await expectNodes(page);
});

for (const viewport of [{ width: 1200, height: 800 }, { width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`Khmer word navigation keeps both timestamps visible at ${viewport.width}×${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    state.profile.preferences.interfaceLanguage = 'km';
    const left = cue('c1', 'កម្ពុជា ខ្មែរ សួស្តី ក្រុង ភ្នំពេញ កម្ពុជា ភ្នំពេញ', 200, 2500,
      [200, 500, 800, 1100, 1400, 1700, 2000], [400, 700, 1000, 1300, 1600, 1900, 2450]);
    const transcript = project().transcript!;
    project().captions[0] = left.caption;
    transcript.tokens = [...left.tokens, ...transcript.tokens!.slice(-2)];
    transcript.segments = structuredClone(project().captions);
    transcript.fullText = project().captions.map(({ text }) => text).join(' ');
    await openTiming(page);
    await page.evaluate(() => document.fonts.ready);
    const row = page.locator('.word-timing-chips');
    const chips = row.getByRole('button');
    const start = page.getByLabel(km.timing.words.edge.start.field, { exact: true });
    const end = page.getByLabel(km.timing.words.edge.end.field, { exact: true });
    if (viewport.width >= 1200) {
      await expectUncovered(start);
      await expectUncovered(end);
      await expect(page.getByRole('button', { name: km.timing.waveform.wordTiming, exact: true })).toBeFocused();
    }
    await expect(chips).toHaveCount(7);
    await chips.first().focus();
    await page.keyboard.press('End');
    await expect(chips.last()).toBeFocused();
    await expect(chips.last()).toHaveAttribute('aria-pressed', 'true');
    await expectUncovered(chips.last());
    await expect(start).toHaveValue('00:02.000');
    await expect(end).toHaveValue('00:02.450');
    const inspector = page.locator('.inspector-content');
    const scroll = () => inspector.evaluate((element) => element.scrollTop);
    const before = await scroll();
    await page.keyboard.press('ArrowLeft');
    await expect(chips.nth(5)).toBeFocused();
    await expect(chips.nth(5)).toHaveAttribute('aria-pressed', 'true');
    await expect(start).toHaveValue('00:01.700');
    await expect(end).toHaveValue('00:01.900');
    expect(await scroll()).toBe(before);
    for (const control of [chips.nth(5), page.locator('.word-timing-selected-head'), start, end]) await expectUncovered(control);
    expect(await inspector.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    if (viewport.width === 390) {
      expect(await page.locator('.fine-timing :is(button, summary, .timing-edge-value input):visible').evaluateAll((controls) =>
        controls.every((control) => control.getBoundingClientRect().height >= 44 && control.getBoundingClientRect().width >= 44))).toBe(true);
    }
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('DOM.enable');
      await session.send('CSS.enable');
      const { root } = await session.send('DOM.getDocument');
      for (const [selector, family] of [
        ['.word-timing-chips button.selected', 'Noto Sans Khmer'],
        ['.word-timing-selected-head button', 'Khmer OS Battambang'],
      ]) {
        const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
        const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
        expect(fonts.filter((font) => font.glyphCount && font.isCustomFont).map((font) => font.familyName), selector).toContain(family);
      }
    } finally { await session.detach(); }
    await page.screenshot({ path: info.outputPath('khmer-selected-word.png'), animations: 'disabled' });
    await page.keyboard.press('Home');
    await expect(chips.first()).toBeFocused();
    await expectUncovered(chips.first());
    await page.keyboard.press('Tab');
    await expect(page.locator('.word-timing-selected-head button')).toBeFocused();
    await expectUncovered(chips.first());
    await page.keyboard.press('Shift+Tab');
    await expect(chips.first()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(chips.nth(1)).toBeFocused();
    await expect(start).toHaveValue('00:00.500');
    if (viewport.width === 1200) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.keyboard.press('End');
      for (const size of [viewport, { width: 1280, height: 720 }]) {
        await page.setViewportSize(size);
        await expect(chips.last()).toBeFocused();
        await expect.poll(() => chips.last().evaluate(el => {
          const rect = el.getBoundingClientRect();
          const strip = el.parentElement!.getBoundingClientRect();
          return rect.left >= strip.left + 3 && rect.right <= strip.right - 3;
        })).toBe(true);
        for (const control of [chips.last(), start, end]) await expectUncovered(control);
      }
    }
    await expectNodes(page);
  });
}
