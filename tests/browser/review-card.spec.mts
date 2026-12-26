import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { cleanFixtures, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);

const review = (page: Page) => page.getByRole('complementary', { name: 'Review workspace', exact: true });
const cardText = (page: Page) => review(page).locator('.review-caption-text');
const actions = (page: Page) => review(page).locator('.review-decision-actions');
const decision = (page: Page, name: string) => review(page).locator('.review-nav-actions, .review-decision-actions').getByRole('button', { name, exact: true });
const editText = (page: Page) => review(page).getByRole('button', { name: 'Edit text', exact: true });
const longCaption = 'Repeat this caption. '.repeat(30).slice(0, 600);
const field = (page: Page) => page.getByRole('textbox', { name: 'Caption 1 text', exact: true });
const captionWrites = (state: FixtureState) => state.requests.filter(({ path, method }) =>
  path === '/api/projects/landscape/captions' && method === 'PUT').map(({ body }) => body);

async function enterReview(page: Page) {
  await page.locator('.stage-rail').getByRole('button', { name: /^Review/ }).click();
  await expect(review(page)).toBeVisible();
}

async function waitForReviewLayout(page: Page) {
  // Measure caption changes only after the workspace's entrance transform ends.
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => page.locator('.review-card').evaluate(node => node.getAnimations().length)).toBe(0);
}

async function capture(page: Page, filename: string) {
  await expect.poll(() => page.locator('video').evaluate((video: HTMLVideoElement) =>
    video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking)).toBe(true);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: path.resolve('.codex-tmp/wave2b3', filename) });
}

for (const locale of ['en', 'km'] as const) test(`Review shortcut hints yield to labels as the inspector narrows in ${locale}`, async ({ page }, info) => {
  const state = await installFixture(page);
  state.profile.preferences.interfaceLanguage = locale;
  await page.setViewportSize({ width: 1920, height: 1000 });
  await openProject(page);
  await page.locator('[data-stage="review"]').click();
  const card = page.locator('.review-card');
  const caps = card.locator('.review-keycap');
  await expect(caps).toHaveText(['R', 'S', 'A']);
  // Exercise the pane breakpoint independently of the viewport and saved arrangement.
  await card.evaluate(el => { el.style.width = '560px'; });
  await expect(caps.first()).toBeVisible();
  for (const cap of await caps.all()) {
    await expect(cap.locator('..')).toHaveAttribute('aria-keyshortcuts', (await cap.textContent())!);
    await expect(cap).toHaveAttribute('aria-hidden', 'true');
  }
  await card.evaluate(el => { el.style.removeProperty('width'); });
  if (locale === 'en') await card.screenshot({ path: info.outputPath('review-shortcuts-desktop.png') });
  await page.setViewportSize({ width: 320, height: 844 });
  for (const cap of await caps.all()) await expect(cap).toBeHidden();
  const decisionBar = card.locator('.review-decision-actions');
  expect(await decisionBar.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test('a focused Review button accepts its own letter shortcut and leaves other actions alone', async ({ page }) => {
  const state = await installFixture(page);
  const captions = state.projects[0].captions;
  captions[2].timingQuality = 'low';
  await openProject(page);
  await enterReview(page);
  const edit = editText(page);
  await edit.press('e');
  await expect(edit).toBeFocused();
  const skip = decision(page, 'Skip');
  await skip.press('a');
  await expect(cardText(page)).toHaveText(captions[0].text);
  await skip.press('s');
  await expect(cardText(page)).toHaveText(captions[1].text);
  await decision(page, 'Approve & next').press('a');
  await expect(cardText(page)).toHaveText(captions[2].text);
});

test('the card presents exact Khmer text, position, reasons and decisions in order', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await installFixture(page);
  const wording = 'កម្ពុជា\nខ្មែររបស់យើង';
  state.projects[0].captions[0].text = wording;
  await openProject(page);
  await enterReview(page);

  await expect(review(page).locator('.review-selection')).toHaveText('Caption 1 · 00:00.200 – 00:01.000');
  expect(await cardText(page).textContent()).toBe(wording);
  await expect(review(page).getByRole('list', { name: 'Review reasons' })).toBeVisible();
  await expect(actions(page)).toBeVisible();
  const parts = ['review-card-head', 'review-caption', 'review-reasons', 'review-nav-actions'];
  await expect(review(page).locator(parts.map(part => `.${part}`).join(', ')))
    .toHaveClass(parts.map(part => new RegExp(`\\b${part}\\b`)));

  const edit = await decision(page, 'Improve…').boundingBox();
  const approve = await decision(page, 'Approve & next').boundingBox();
  expect(approve!.x).toBeGreaterThanOrEqual(edit!.x + edit!.width);
  const typography = await cardText(page).evaluate((node) => {
    const css = getComputedStyle(node);
    return {
      khmerFirst: css.fontFamily.split(',')[0].replace(/["']/g, '') === 'Noto Sans Khmer',
      size: css.fontSize,
      lineHeight: parseFloat(css.lineHeight) / parseFloat(css.fontSize),
      whitespace: css.whiteSpace,
    };
  });
  expect(typography).toMatchObject({ khmerFirst: true, size: '18px', whitespace: 'pre-wrap' });
  expect(typography.lineHeight).toBeGreaterThanOrEqual(1.7);
  const geometry = await actions(page).evaluate((bar) => ({
    gap: bar.getBoundingClientRect().top - bar.previousElementSibling!.getBoundingClientRect().bottom,
    scrollable: bar.closest('.inspector-content')!.scrollHeight > bar.closest('.inspector-content')!.clientHeight,
  }));
  expect(geometry.scrollable).toBe(false);
  expect(geometry.gap).toBeGreaterThan(0);
  const textBox = (await cardText(page).boundingBox())!;
  const editBox = (await editText(page).boundingBox())!;
  expect(Math.abs(editBox.y - textBox.y)).toBeLessThanOrEqual(8);
  expect(editBox.x).toBeGreaterThanOrEqual(textBox.x + textBox.width);
  await capture(page, 'review-1440x900.png');
});

test('live card text adds no caption writes to the existing edit and save path', async ({ page, context }) => {
  const control = await context.newPage();
  const baseline = await installFixture(control);
  const state = await installFixture(page);
  const wording = 'ថ្មី\nខ្មែររបស់យើង';
  for (const [target, fixture, inReview] of [[control, baseline, false], [page, state, true]] as const) {
    fixture.profile.preferences.autosaveDelayMs = 60_000;
    await openProject(target);
    if (inReview) {
      await enterReview(target);
      await waitForReviewLayout(target);
    }
    expect(captionWrites(fixture)).toHaveLength(0);
    const decisionY = inReview ? (await actions(target).boundingBox())!.y : undefined;
    await field(target).fill(wording);
    if (inReview) {
      expect(await cardText(target).textContent()).toBe(wording);
      expect((await actions(target).boundingBox())!.y).toBe(decisionY);
    }
    expect(captionWrites(fixture)).toHaveLength(0);
    await target.locator('.stage-rail').getByRole('button', { name: 'Captions', exact: true }).focus();
    await expect.poll(() => captionWrites(fixture).length).toBe(1);
  }
  expect(captionWrites(state)).toEqual(captionWrites(baseline));
  await control.close();
});

test('Edit text shares keyboard focus and list reveal with E without transcript tokens', async ({ page }) => {
  const state = await installFixture(page);
  state.projects[0].transcript = null;
  await openProject(page);
  await enterReview(page);
  const edit = review(page).getByRole('group', { name: 'Caption text', exact: true }).getByRole('button', { name: 'Edit text', exact: true });
  await expect(edit).toHaveAttribute('aria-keyshortcuts', 'E');
  await expect(decision(page, 'Edit text')).toHaveCount(0);
  await expect(decision(page, 'Improve…')).toHaveCount(0);

  const list = page.locator('.caption-list');
  const readFocus = () => field(page).evaluate((node: HTMLTextAreaElement) => ({
    focusVisible: node.matches(':focus-visible'),
    isSelected: node.selectionStart === 0 && node.selectionEnd === node.value.length,
    scroll: node.closest('.caption-list')!.scrollTop,
  }));
  await review(page).locator('.inspector-heading').evaluate((node: HTMLElement) => node.focus({ preventScroll: true }));
  await page.keyboard.press('e');
  await expect(field(page)).toBeFocused();
  const keyboard = await readFocus();
  await list.evaluate((node) => { node.scrollTop = 0; });
  await edit.press('Enter');
  await expect(field(page)).toBeFocused();
  const button = await readFocus();
  expect(keyboard).toMatchObject({ focusVisible: true, isSelected: true });
  expect(button).toMatchObject({ focusVisible: true, isSelected: true });
  expect(button.scroll).toBeLessThanOrEqual(keyboard.scroll);
});

for (const approved of [false, true]) test(`Review defers duplicate IDs to per-row approval when the other approval is ${approved}`, async ({ page }) => {
  const state = await installFixture(page);
  state.profile.preferences.autosaveDelayMs = 100;
  const [first, second] = state.projects[0].captions;
  Object.assign(second, { id: first.id, approved, timingLocked: true });
  await openProject(page);
  await enterReview(page);
  await expect(review(page).locator('.review-approve-next')).toBeDisabled();
  await expect(review(page)).toContainText('Several captions share this ID');
  await page.keyboard.press('a');
  await expect(page.locator('.review-undo-toast')).toHaveCount(0);
  await page.getByRole('group', { name: 'Caption 1', exact: true }).locator('.row-approve').click();
  await expect.poll(() => captionWrites(state).length).toBe(1);
  expect(state.projects[0].captions[0].approved).toBe(true);
  expect(state.projects[0].captions[1]).toMatchObject({ text: second.text, approved, timingLocked: true });
});

test('Review never redirects an edit from an approved twin to a pending one', async ({ page }) => {
  const state = await installFixture(page);
  const [first, second] = state.projects[0].captions;
  Object.assign(first, { approved: true, text: 'Reviewed first' });
  Object.assign(second, { id: first.id, approved: false, text: 'Pending second', timingQuality: 'low' });
  await openProject(page);
  await enterReview(page);
  const pending = page.getByRole('textbox', { name: 'Caption 2 text', exact: true });
  await expect(pending).toHaveValue('Pending second');
  await expect(editText(page)).toBeDisabled();
  await expect(decision(page, 'Improve…')).toBeDisabled();
  await review(page).locator('.inspector-heading').evaluate((node: HTMLElement) => node.focus({ preventScroll: true }));
  await page.keyboard.press('e');
  await expect(pending).not.toBeFocused();
  await pending.fill('Direct row edit');
  await pending.press('Tab');
  await expect.poll(() => captionWrites(state).length).toBe(1);
  expect(state.projects[0].captions[0]).toMatchObject({ approved: true, text: 'Reviewed first' });
  expect(state.projects[0].captions[1].text).toBe('Direct row edit');
});

test('Skip and Previous can cross a pair of pending legacy twins without changing the count', async ({ page }) => {
  const state = await installFixture(page);
  const [first, second, third] = state.projects[0].captions;
  second.id = first.id;
  third.timingQuality = 'low';
  await openProject(page);
  await enterReview(page);
  await expect(review(page).locator('#review-remaining')).toContainText('3');
  await decision(page, 'Skip').click();
  await expect(cardText(page)).toHaveText(third.text);
  await expect(decision(page, 'Skip')).toBeDisabled();
  await decision(page, 'Previous').click();
  await expect(cardText(page)).toHaveText(first.text);
  await decision(page, 'Skip').press('s');
  await expect(cardText(page)).toHaveText(third.text);
  await expect(review(page).locator('#review-remaining')).toContainText('3');
  expect(captionWrites(state)).toHaveLength(0);
});

test('row selection, approval, Skip, Previous and Undo show their current target', async ({ page }) => {
  const state = await installFixture(page);
  const captions = state.projects[0].captions;
  captions[2].timingQuality = 'low';
  await openProject(page);
  await enterReview(page);
  await page.getByRole('group', { name: 'Caption 2', exact: true }).locator('.row-index').click();
  await expect(cardText(page)).toHaveText(captions[1].text);
  await decision(page, 'Previous').click();
  await expect(cardText(page)).toHaveText(captions[0].text);
  await decision(page, 'Approve & next').click();
  await expect(cardText(page)).toHaveText(captions[1].text);
  await decision(page, 'Skip').click();
  await expect(cardText(page)).toHaveText(captions[2].text);
  await decision(page, 'Previous').click();
  await expect(cardText(page)).toHaveText(captions[1].text);
  await page.locator('.review-undo-toast').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(cardText(page)).toHaveText(captions[0].text);
});

for (const [width, height, locale] of [
  [1440, 1000, 'en'], [1200, 800, 'km'], [1280, 720, 'en'], [1920, 1080, 'en'],
  [900, 1200, 'en'], [390, 844, 'en'], [320, 844, 'km'],
] as const) {
  test(`Review approvals stay under the pointer across changing reasons and wrapping at ${width}x${height} in ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const state = await installFixture(page);
    state.profile.preferences.interfaceLanguage = locale;
    state.profile.preferences.autoPlayNextReview = true;
    const captions = state.projects[0].captions;
    captions[2].text = longCaption;
    captions.push({ ...captions[1], id: 'c4', startMs: 3400, endMs: 4000, text: 'កម្ពុជា' });
    await openProject(page);
    await page.locator('[data-stage="review"]').click();
    const card = page.locator('.review-card');
    const evidence = card.locator('.review-evidence');
    const approve = card.locator('.review-approve-next');
    await expect(card.locator('.review-reasons li')).toHaveCount(2);
    await waitForReviewLayout(page);
    await expect(approve).toBeInViewport({ ratio: 1 });
    const start = (await approve.boundingBox())!;
    const improve = card.locator('.review-improve');
    const improveStart = await improve.boundingBox();
    const x = start.x + start.width / 2;
    const y = start.y + start.height / 2;
    await capture(page, `review-pending-${width}x${height}.png`);

    // A locator click would follow a moving button and hide the regression.
    for (const caption of captions.slice(1)) {
      await page.mouse.click(x, y);
      await expect(card.locator('.review-caption-text')).toHaveText(caption.text);
      expect(await evidence.evaluate(node => node.scrollTop)).toBe(0);
      if (caption === captions[1]) await expect(card.locator('.review-reasons li')).toHaveCount(1);
      if (caption === captions[2]) {
        await evidence.evaluate(node => { node.scrollTop = node.scrollHeight; });
        expect(await evidence.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      }
      await expect(page.locator('.review-undo-toast')).toBeVisible();
      expect(await approve.boundingBox()).toEqual(start);
      expect(await improve.boundingBox()).toEqual(improveStart);
      expect(await approve.evaluate((button, point) =>
        button.contains(document.elementFromPoint(point.x, point.y)), { x, y })).toBe(true);
    }
  });
}

test('phone Review keeps Undo clear of the next keyboard approval', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const state = await installFixture(page);
  const captions = state.projects[0].captions;
  captions[2].timingQuality = 'low';
  await openProject(page);
  await enterReview(page);
  const approve = decision(page, 'Approve & next');
  await approve.press('Enter');
  await expect(cardText(page)).toHaveText(captions[1].text);
  await expect(approve).toBeFocused();
  const notice = page.locator('.review-undo-toast');
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(approve).toBeInViewport({ ratio: 1 });
  const actionBox = (await approve.boundingBox())!;
  const noticeBox = (await notice.boundingBox())!;
  expect(noticeBox.y).toBeGreaterThanOrEqual(actionBox.y + actionBox.height);
  await page.keyboard.press('Enter');
  await expect(cardText(page)).toHaveText(captions[2].text);
  await notice.getByRole('button', { name: 'Undo', exact: true }).press('Enter');
  await expect(cardText(page)).toHaveText(captions[1].text);
});

test.describe('phone Review touch targets', () => {
  test.use({ hasTouch: true });
  test('Undo is directly reachable over a pre-existing storage notice', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const state = await installFixture(page);
    const captions = state.projects[0].captions;
    captions[2].timingQuality = 'low';
    await page.route('**/api/system/project-storage', (route) => route.fulfill({ json: {
      schemaVersion: 1, checkedAt: '2026-11-28T00:00:00.000Z', loadedProjectCount: 1,
      readableProjectCount: 1, unreadableProjectCount: 0, missingProjectCount: 0, duplicateProjectCount: 0,
      directoryUnreadable: false, orderUnreadable: false, legacyUnreadable: false, migrationPending: true, restartRequired: false,
    } }));
    await openProject(page);
    await enterReview(page);
    const storage = page.locator('.toast-stack .toast').filter({ has: page.getByRole('button', { name: 'Review storage', exact: true }) });
    await expect(storage).toBeInViewport({ ratio: 1 });
    const approve = decision(page, 'Approve & next');
    const rect = (await approve.boundingBox())!;
    const x = Math.round(rect.x + rect.width * 0.65);
    const y = Math.round(rect.y + rect.height / 2);
    await page.touchscreen.tap(x, y);
    await expect(cardText(page)).toHaveText(captions[1].text);
    const undo = page.locator('.review-undo-toast .toast-action');
    await expect.poll(() => undo.evaluate((button) => {
      const stack = button.closest<HTMLElement>('.toast-stack')!;
      const { x, y, width, height } = button.getBoundingClientRect();
      const top = stack.getBoundingClientRect().top + stack.clientTop;
      return y >= top - 1 && y + height <= top + stack.clientHeight + 1
        && document.elementFromPoint(x + width / 2, y + height / 2)?.closest('button') === button;
    })).toBe(true);
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.matches('.review-approve-next'), [x, y])).toBe(true);
    const hit = (await undo.boundingBox())!;
    await page.touchscreen.tap(hit.x + hit.width / 2, hit.y + hit.height / 2);
    await expect(cardText(page)).toHaveText(captions[0].text);
    await expect(storage).toBeInViewport({ ratio: 1 });
  });

  for (const width of [320, 390]) for (const locale of ['en', 'km'] as const) {
    test(`repeated taps advance and deliberate Undo restores at ${width}px in ${locale}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
      const state = await installFixture(page);
      state.profile.preferences.interfaceLanguage = locale;
      const captions = state.projects[0].captions;
      captions[2].timingQuality = 'low';
      await openProject(page);
      await page.locator('[data-stage="review"]').tap();
      await page.evaluate(() => document.fonts.ready);
      const approve = page.locator('.review-approve-next');
      const current = page.locator('.review-caption-text');
      const notice = page.locator('.review-undo-toast');
      await expect(current).toHaveText(captions[0].text);
      await expect(approve).toBeInViewport({ ratio: 1 });
      const rect = (await approve.boundingBox())!;
      const x = Math.round(rect.x + rect.width * 0.65);
      const y = Math.round(rect.y + rect.height / 2);
      const targetAtPoint = () => page.evaluate(([x, y]) =>
        document.elementFromPoint(x, y)?.closest('button')?.matches('.review-approve-next') === true, [x, y]);
      await page.touchscreen.tap(x, y);
      await expect(current).toHaveText(captions[1].text);
      await expect(notice).toBeInViewport({ ratio: 1 });
      expect((await approve.boundingBox())!.y).toBeCloseTo(rect.y, 0);
      expect(await targetAtPoint()).toBe(true);
      await page.screenshot({ path: info.outputPath('after-first-approval.png') });
      await page.touchscreen.tap(x, y);
      await expect(current).toHaveText(captions[2].text);
      await notice.locator('.toast-action').tap();
      await expect(current).toHaveText(captions[1].text);
      await expect(notice).toHaveCount(0);
      expect(await targetAtPoint()).toBe(true);
      await page.touchscreen.tap(x, y);
      await expect(current).toHaveText(captions[2].text);
      if (width === 390 && locale === 'en') {
        await expect(notice).toHaveCount(0, { timeout: 12_000 });
      } else {
        await notice.getByRole('button').last().tap();
        await expect(notice).toHaveCount(0);
      }
      await expect(page.locator('.review-position-footer')).toBeVisible();
      expect((await approve.boundingBox())!.y).toBeCloseTo(rect.y, 0);
    });
  }
});

test('More review options keeps the profile request and existing advanced controls', async ({ page }) => {
  const state = await installFixture(page);
  await openProject(page);
  await enterReview(page);
  await waitForReviewLayout(page);
  const options = review(page).locator('.advanced-review-tools');
  const approve = decision(page, 'Approve & next');
  const approveY = (await approve.boundingBox())!.y;
  const profile = options.getByRole('combobox', { name: 'Review profile', exact: true });
  await expect(profile).toBeHidden();
  await options.getByText('More review options', { exact: true }).click();
  expect((await approve.boundingBox())!.y).toBeCloseTo(approveY, 0);
  await expect(profile).toBeVisible();
  await expect(options.getByRole('combobox', { name: 'Review focus', exact: true })).toBeVisible();
  for (const name of ['Play with context', 'Lock text', 'Lock timing', 'Unlock']) {
    await expect(options.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await profile.selectOption('capcut-srt');
  await expect.poll(() => state.requests
    .filter(({ path, method }) => path === '/api/profile' && method === 'PATCH')
    .map(({ body }) => body)).toEqual([{ preferences: { qaProfileId: 'capcut-srt' } }]);
});

test('a range begins with the first caption and reports additional selections', async ({ page }) => {
  const state = await installFixture(page);
  state.projects[0].captions[2].timingQuality = 'low';
  await openProject(page);
  await enterReview(page);
  await page.getByRole('group', { name: 'Caption 3', exact: true }).locator('.row-index').click({ modifiers: ['Shift'] });
  await expect(review(page).locator('.review-selection')).toContainText('+2 more selected');
  await expect(cardText(page)).toHaveText(state.projects[0].captions[0].text);
});

test('Review navigation and decisions keep their keyboard order', async ({ page }) => {
  const state = await installFixture(page);
  state.projects[0].captions[2].timingQuality = 'low';
  await openProject(page);
  await enterReview(page);
  await page.getByRole('group', { name: 'Caption 2', exact: true }).locator('.row-index').click();

  const previous = decision(page, 'Previous');
  await expect(previous).toBeEnabled();
  await expect(decision(page, 'Skip')).toBeEnabled();
  await previous.focus();
  await expect(previous).toBeFocused();
  for (const control of [
    decision(page, 'Replay'),
    decision(page, 'Skip'),
    review(page).getByRole('checkbox', { name: 'Auto-play next', exact: true }),
    decision(page, 'Improve…'),
    decision(page, 'Approve & next'),
  ]) {
    await page.keyboard.press('Tab');
    await expect(control).toBeFocused();
  }
});

test('Khmer Review keeps phone keyboard targets clear of the sticky preview and decisions', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const state = await installFixture(page);
  state.profile.preferences.interfaceLanguage = 'km';
  state.projects[0].captions[0].text = 'ឆ្លងកាត់ផ្លូវនៅពេលព្រឹក ពួកយើងជួបគ្នាម្ដងទៀត';
  await openProject(page);
  await page.locator('[data-stage=review]').click();
  await waitForReviewLayout(page);
  await expect(page.locator('.inspector-heading')).toBeFocused();

  const nav = page.locator('.review-nav-actions');
  const replay = nav.locator('[aria-keyshortcuts="R"]');
  const skip = nav.locator('[aria-keyshortcuts="S"]');
  const autoplay = nav.getByRole('checkbox');
  expect((await nav.locator('label').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const hitTest = (el: Element) => {
    const rect = el.getBoundingClientRect();
    return [rect.top + 2, rect.bottom - 2].every(y => el.contains(document.elementFromPoint(rect.x + rect.width / 2, y)));
  };
  for (const control of [replay, skip, autoplay]) await expect.poll(() => control.evaluate(hitTest)).toBe(true);
  await page.locator('.review-caption-edit').focus();
  for (const control of [replay, skip, autoplay]) {
    if (control === autoplay) {
      // Simulate browsing back up while Skip owns focus. The next Tab must
      // reveal the entire label even when its input is inside the viewport.
      await control.evaluate(input => {
        const bar = document.querySelector('.review-decision-actions')!.getBoundingClientRect();
        const box = input.getBoundingClientRect();
        input.closest('.editor-workbench')!.scrollBy({ top: box.y + box.height / 2 - (bar.y + bar.height / 2), behavior: 'instant' });
      });
      expect(await autoplay.evaluate(hitTest)).toBe(false);
    }
    await page.keyboard.press('Tab');
    await expect(control).toBeFocused();
    await expect.poll(() => control.evaluate(hitTest)).toBe(true);
  }
  await expect.poll(() => nav.locator('label').evaluate(hitTest)).toBe(true);
  const checked = await autoplay.isChecked();
  await page.keyboard.press('Space');
  await expect(autoplay).toBeChecked({ checked: !checked });
});

test('long content leaves the desktop decision bar fully visible at scroll zero', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const state = await installFixture(page);
  const wording = longCaption;
  state.projects[0].captions[0].text = wording;
  await openProject(page);
  await enterReview(page);
  await waitForReviewLayout(page);
  await expect(review(page).getByRole('list', { name: 'Review reasons' }).getByRole('listitem')).toHaveCount(3);
  expect(await cardText(page).textContent()).toBe(wording);
  expect(await decision(page, 'Approve & next').evaluate((node) => {
    const port = node.closest('.inspector-content')!;
    const box = node.getBoundingClientRect();
    const bounds = port.getBoundingClientRect();
    return port.scrollTop === 0
      && box.top >= bounds.top && box.bottom <= bounds.bottom && box.bottom <= innerHeight
      && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })).toBe(true);
  await capture(page, 'review-1366x768.png');

  const positions = () => review(page).locator('.review-nav-actions button, .review-decision-actions button')
    .evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().top));
  const before = await positions();
  const evidence = review(page).locator('.review-evidence');
  await evidence.press('ArrowDown');
  await expect.poll(() => evidence.evaluate(port => port.scrollTop)).toBeGreaterThan(0);
  await expect(cardText(page)).toHaveText(wording);
  await evidence.evaluate(port => port.scrollTo({ top: port.scrollHeight, behavior: 'instant' }));
  expect(await evidence.evaluate(port => port.scrollTop)).toBeGreaterThan(0);
  await expect(evidence.getByRole('listitem').last()).toBeInViewport({ ratio: 0.99 });
  expect(await positions()).toEqual(before);
  await expect(decision(page, 'Approve & next')).toBeInViewport({ ratio: 1 });
});

for (const locale of ['en', 'km'] as const) test(`phone Review entry exposes replay, skip and approval in ${locale}`, async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await installFixture(page);
  state.profile.preferences.interfaceLanguage = locale;
  await openProject(page);
  await page.locator('[data-stage=review]').click();
  const heading = page.locator('.workspace-inspector .inspector-heading');
  await expect(heading).toBeFocused();
  await expect.poll(() => heading.evaluate(node => {
    const box = node.getBoundingClientRect();
    const x = box.left + box.width / 2;
    return [box.top + 2, box.bottom - 2].every(y => node.contains(document.elementFromPoint(x, y)));
  })).toBe(true);
  const card = page.locator('.review-card');
  await expect.poll(() => card.evaluate((node) => {
    const targets = node.querySelectorAll('.review-nav-actions button:not(:disabled), .review-approve-next, .review-caption-text');
    return targets.length >= 4 && [...targets].every((target) => {
      const box = target.getBoundingClientRect();
      return target.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
  })).toBe(true);
  await page.screenshot({ path: info.outputPath('entry.png') });
});

test('phone keyboard entry keeps the focused Review heading clear of the sticky preview', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installFixture(page);
  await openProject(page);
  await page.keyboard.press('Tab');
  await page.locator('[data-stage=review]').press('Enter');
  const heading = page.locator('.workspace-inspector .inspector-heading');
  await expect(heading).toBeFocused();
  await expect.poll(() => heading.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  })).toBe(true);
});

test('phone content and all card buttons fit without covering the list or preview', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installFixture(page);
  await openProject(page);
  await enterReview(page);
  await expect(decision(page, 'Approve & next')).toBeInViewport({ ratio: 1 });
  await capture(page, 'review-390x844.png');
  await cardText(page).evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await expect(cardText(page)).toBeInViewport();
  await review(page).getByText('More review options', { exact: true }).click();
  for (const button of await review(page).locator('.review-active').getByRole('button').all()) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await decision(page, 'Approve & next').scrollIntoViewIfNeeded();
  expect(await actions(page).evaluate((node) => {
    const bar = node.getBoundingClientRect();
    const preview = document.querySelector('.stage-column')!.getBoundingClientRect();
    const list = document.querySelector('.caption-list')!.getBoundingClientRect();
    const port = node.closest('.editor-workbench')!;
    const inspector = node.closest('.inspector-content')!;
    return {
      fits: [document.documentElement, port, inspector].every((element) => element.scrollWidth <= element.clientWidth + 1),
      clearsPreview: bar.top >= preview.bottom,
      clearsList: bar.top >= list.bottom,
    };
  })).toEqual({ fits: true, clearsPreview: true, clearsList: true });
});

test('phone long-caption entry pins decisions only while the card is on screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await installFixture(page);
  state.projects[0].captions[0].text = longCaption;
  await openProject(page);
  await enterReview(page);

  const approve = decision(page, 'Approve & next');
  await expect(approve).toBeInViewport({ ratio: 1 });
  const card = review(page).locator('.review-card.review-active');
  const workbench = page.locator('.editor-workbench');
  await workbench.evaluate((port) => port.scrollTo({ top: 0, behavior: 'instant' }));
  await expect(page.locator('.caption-list')).toBeInViewport();
  expect((await card.boundingBox())!.y).toBeGreaterThanOrEqual(844);
  await expect(actions(page)).not.toBeInViewport();

  await card.evaluate((node) => {
    const port = node.closest('.editor-workbench')!;
    // Place half the card below the scrollport, independent of the evidence height.
    const card = node.getBoundingClientRect();
    const target = port.getBoundingClientRect().bottom - card.height / 2;
    port.scrollTo({ top: port.scrollTop + card.top - target, behavior: 'instant' });
  });
  const cardBox = (await card.boundingBox())!;
  expect(cardBox.y).toBeLessThan(844);
  expect(cardBox.y + cardBox.height).toBeGreaterThan(844);
  const rowBox = (await actions(page).boundingBox())!;
  const workbenchBox = (await workbench.boundingBox())!;
  expect(rowBox.y + rowBox.height).toBeCloseTo(workbenchBox.y + workbenchBox.height, 0);
  await expect(approve).toBeInViewport({ ratio: 1 });
  await capture(page, 'review-390x844-long-mid-scroll.png');
});
