import type { Locator, Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { cleanFixtures, installFixture, openProject, prepareFixtures } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);

const stage = (page: Page, name: 'review' | 'captions') => page.locator(`.stage-rail [data-stage="${name}"]`);
const cue = (page: Page, id: string) => page.locator(`.caption-row[data-caption-id="${id}"]`);
const next = (page: Page) => page.locator('.review-nav-actions [aria-keyshortcuts="S"]');
const wording = 'យើងធ្វើដំណើរតាមទូក';

async function editor(page: Page, locale: 'en' | 'km' = 'en', onlyLast = false) {
  const state = await installFixture(page);
  state.profile.preferences.interfaceLanguage = locale;
  state.profile.preferences.autoPlayNextReview = false;
  state.profile.preferences.autoLoopReview = false;
  state.profile.preferences.autosaveDelayMs = 60_000;
  const [first, second, third] = state.projects[0].captions;
  first.timingQuality = 'high';
  first.text = 'សួស្តី';
  second.timingQuality = onlyLast ? 'high' : 'low';
  third.text = 'យើងធ្វើដំណើរតាមទូកទៅកាន់ភ្នំពេញ និងមើលទេសភាពតាមដងទន្លេ Tonlé Sap';
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openProject(page);
  return state;
}

for (const locale of ['en', 'km'] as const) test(`cleared Review cue stays editable without inflating the queue or approving anything (${locale})`, async ({ page }, info) => {
  const state = await editor(page, locale);
  await stage(page, 'review').click();
  await next(page).click();
  const third = cue(page, 'c3');
  const field = third.locator('textarea');
  await page.locator('.review-caption-edit').click();
  await expect(field).toBeFocused();
  const original = await field.elementHandle();
  await field.dispatchEvent('compositionstart', { data: wording });
  await page.keyboard.insertText(wording);
  await field.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(wording);
  const count = page.locator('.caption-panel .panel-head-copy > span');
  await expect(count).toHaveText(locale === 'en' ? '1 to review' : '1 ត្រូវពិនិត្យ');
  await expect(stage(page, 'review').locator('.tool-badge')).toHaveText('1');
  await expect(page.locator('#review-remaining')).toContainText('1');
  expect(state.requests.filter(r => r.path.endsWith('/captions') && r.method === 'PUT')).toHaveLength(0);
  await field.dispatchEvent('compositionend', { data: wording });
  await field.press('Tab');
  await expect(third.locator(':focus')).toHaveCount(1);
  await expect(third.locator('.review-cleared')).toBeVisible();
  await expect(page.locator('.review-no-flags')).toBeVisible();
  await expect(page.locator('.review-caption-text')).toHaveText(wording);
  await expect.poll(() => state.projects[0].captions[2].text).toBe(wording);
  await page.screenshot({ path: info.outputPath(`cleared-${locale}-1440x1000.png`) });
  await page.locator('.review-caption-edit').click();
  expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
  await expect(next(page)).toHaveAccessibleName(locale === 'en' ? 'Next flagged cue' : 'ពិនិត្យឃ្លាបន្ទាប់');
  await next(page).click();
  await expect(third).toHaveCount(0);
  await expect(cue(page, 'c2')).toHaveClass(/selected-range/);
  await expect(count).toContainText('1');
  await stage(page, 'captions').click();
  await expect(third.locator('.row-approve')).toHaveAttribute('aria-pressed', 'false');
  await expect(cue(page, 'c2').locator('.row-approve')).toHaveAttribute('aria-pressed', 'false');
  expect(state.projects[0].captions.every(row => !row.approved)).toBe(true);
});

test('a pointer approval through blur acts on the named cue, not the remaining flag', async ({ page }) => {
  await editor(page);
  await stage(page, 'review').click();
  await next(page).click();
  const third = cue(page, 'c3');
  await third.locator('textarea').fill(wording);
  await page.locator('.review-approve-next').click();
  await expect(cue(page, 'c2')).toHaveClass(/selected-range/);
  await expect(cue(page, 'c2').locator('.row-approve')).toHaveAttribute('aria-pressed', 'false');
  await stage(page, 'captions').click();
  await expect(third.locator('.row-approve')).toHaveAttribute('aria-pressed', 'true');
  await expect(third.locator('textarea')).toHaveValue(wording);
});

test('A approves only the cleared target and Undo restores its wording without re-flagging it', async ({ page }) => {
  await editor(page);
  await stage(page, 'review').press('Enter');
  await next(page).press('Enter');
  const third = cue(page, 'c3');
  await third.locator('textarea').fill(wording);
  const approve = page.locator('.review-approve-next');
  await approve.press('a');
  await expect(third).toHaveCount(0);
  await expect(cue(page, 'c2')).toHaveClass(/selected-range/);
  await expect(cue(page, 'c2').locator('.row-approve')).toHaveAttribute('aria-pressed', 'false');
  await page.locator('.review-undo-toast').getByRole('button', { name: 'Undo', exact: true }).press('Enter');
  await expect(third).toHaveClass(/selected-range/);
  await expect(third.locator('textarea')).toHaveValue(wording);
  await expect(third.locator('.row-approve')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.review-no-flags')).toHaveText('No flags on this cue');
  await expect(page.locator('#review-remaining')).toContainText('1');
  await expect(approve).toBeFocused();
});

test('clearing the final flag keeps the editor mounted through blur but ends the pin on stage exit', async ({ page }) => {
  const state = await editor(page, 'en', true);
  await stage(page, 'review').click();
  const third = cue(page, 'c3');
  const field = third.locator('textarea');
  await field.fill(wording);
  await expect(field).toBeFocused();
  await expect(page.locator('.review-completion')).toContainText('No automatic risks detected');
  await expect(page.locator('.caption-panel .panel-head-copy > span')).toHaveText('0 to review');
  await field.press('Tab');
  await expect(third.locator(':focus')).toHaveCount(1);
  await expect(third.locator('.row-approve')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => state.projects[0].captions[2].text).toBe(wording);
  await stage(page, 'captions').click();
  await stage(page, 'review').click();
  await expect(page.locator('.caption-row')).toHaveCount(0);
  expect(state.projects[0].captions.every(row => !row.approved)).toBe(true);
});

test('Review keyboard entry, Skip boundary and return retain useful focus and resume only a pending cue', async ({ page }) => {
  await editor(page);
  await stage(page, 'review').press('Enter');
  await expect(page.locator('.inspector-heading')).toBeFocused();
  await page.keyboard.press('e');
  await expect(cue(page, 'c2').locator('textarea')).toBeFocused();
  await next(page).press('Enter');
  await expect(next(page)).toBeDisabled();
  await expect(page.locator('.review-nav-actions [aria-keyshortcuts="R"]')).toBeFocused();
  await stage(page, 'captions').click();
  await stage(page, 'review').click();
  await expect(cue(page, 'c3')).toHaveClass(/selected-range/);
  await stage(page, 'captions').click();
  await cue(page, 'c3').locator('textarea').fill(wording);
  await stage(page, 'review').click();
  await expect(cue(page, 'c2')).toHaveClass(/selected-range/);
  await expect(cue(page, 'c3')).toHaveCount(0);
});

async function expectVisibleSelection(field: Locator) {
  await expect.poll(() => field.evaluate((node: HTMLTextAreaElement) => {
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const hits = [0.08, 0.25, 0.5, 0.75, 0.92].filter(y =>
      document.elementFromPoint(x, rect.top + rect.height * y) === node).length;
    return [node === document.activeElement, node.selectionStart, node.selectionEnd, hits];
  })).toEqual([true, 2, 5, 5]);
}

for (const locale of ['en', 'km'] as const) test(`Escape and responsive reflow keep the same focused cue clear of the preview (${locale})`, async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const state = await editor(page, locale);
  await stage(page, 'review').press('Enter');
  await expect(page.locator('.inspector-heading')).toBeFocused();
  await page.keyboard.press('e');
  const field = cue(page, 'c2').locator('textarea');
  await expect(field).toBeFocused();
  const before = await field.evaluateHandle((node: HTMLTextAreaElement) => {
    node.setSelectionRange(2, 5);
    return [node, node.closest('.caption-list'), document.querySelector('video')];
  });
  await expectVisibleSelection(field);
  await page.keyboard.press('Escape');
  await expect(stage(page, 'captions')).toHaveAttribute('aria-pressed', 'true');
  for (const [width, height] of [[1024,768], [1200,800], [1199,800], [390,844], [1280,720]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expectVisibleSelection(field);
    expect(await before.evaluate(([field, list, video]) => field === document.activeElement
      && list === document.querySelector('.caption-list') && video === document.querySelector('video'))).toBe(true);
    await page.screenshot({ path: info.outputPath(`escaped-${locale}-${width}x${height}.png`) });
  }
  expect(state.requests.filter(r => r.path.endsWith('/captions') && r.method === 'PUT')).toHaveLength(0);
});
