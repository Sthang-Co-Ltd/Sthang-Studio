import type { Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { cleanFixtures, expandAppearanceSection, installFixture, openProject, prepareFixtures } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);

const stage = (page: Page, name: string) => page.locator(`.stage-rail [data-stage="${name}"]`);
const summary = (page: Page) => page.locator('#export-check-summary');

async function openHighlighted(page: Page, language: 'en' | 'km' = 'en') {
  const state = await installFixture(page);
  state.profile.preferences.interfaceLanguage = language;
  const project = state.projects[0];
  project.captionAppearance = { ...project.captionAppearance!, highlightMode: 'word' };
  project.transcript = null;
  await openProject(page);
  return project;
}

test('two pending captions, five MP4 suggestions and two SRT suggestions describe different work', async ({ page }) => {
  const project = await openHighlighted(page);
  await stage(page, 'review').click();
  await expect(page.locator('#review-remaining')).toHaveText('2 flagged captions left');
  await stage(page, 'export').click();
  await expect(summary(page).locator('p')).toHaveText(['MP4 · No caption blockers · 5 suggestions', '2 caption checks · 3 word timing checks']);
  await page.locator('.export-check-details summary').click();
  await expect(page.locator('.export-check-item[data-severity="advisory"]')).toHaveCount(5);
  await page.getByRole('button', { name: /Captions file/ }).click();
  await expect(summary(page).locator('p')).toHaveText(['SRT · No caption blockers · 2 suggestions', '2 caption checks']);
  await page.locator('.handoff-advanced summary').click();
  await page.getByRole('button', { name: /^One word per caption \(SRT\)/ }).click();
  await expect(summary(page).locator('p')).toHaveText(['WORD SRT · 3 blockers · 2 suggestions', '2 caption checks']);
  await expect(page.locator('.export-check-item[data-severity="blocker"]')).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'Download WORD SRT' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();

  await stage(page, 'review').click();
  const approve = page.getByRole('button', { name: 'Approve & next', exact: true });
  await approve.click();
  await expect(page.locator('#review-remaining')).toHaveText('1 flagged caption left');
  await approve.click();
  await expect(page.locator('.review-completion')).toContainText('including approved captions');
  await expect(stage(page, 'review')).toHaveAccessibleName('Review');
  await stage(page, 'export').click();
  await page.locator('.export-mode-switch button').first().click();
  await expect(summary(page)).toContainText('5 suggestions');
  await expect(summary(page)).toContainText('Checks include approved captions.');
  await stage(page, 'appearance').click();
  await expandAppearanceSection(page, 'words');
  await page.getByRole('button', { name: 'Highlight spoken word', exact: true }).click();
  await expect.poll(() => project.captionAppearance?.highlightMode).toBe('off');
  await stage(page, 'export').click();
  await expect(summary(page)).toContainText('MP4 · No caption blockers · 2 suggestions');
  await expect(summary(page)).not.toContainText('word timing');
});

test('a live edit clears the last suggestion, then a blank caption has one SRT blocker', async ({ page }) => {
  const state = await installFixture(page);
  const project = state.projects[0];
  project.captions = [{ id: 'c1', startMs: 100, endMs: 1800, text: 'Hello  there' }];
  project.transcript = null;
  await openProject(page);
  await stage(page, 'export').click();
  await page.getByRole('button', { name: /Captions file/ }).click();
  await expect(summary(page)).toContainText('1 caption check');
  const wording = page.getByLabel('Caption 1 text', { exact: true });
  await wording.fill('Hello there');
  await expect(summary(page)).toHaveText('SRT · No caption blockers');
  await expect(page.locator('.export-check-details')).toHaveCount(0);
  await expect(stage(page, 'review')).toHaveAccessibleName('Review');
  await wording.fill('');
  await expect(summary(page)).toHaveText('SRT · 1 blocker');
  await expect(page.locator('.export-check-item')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeDisabled();
  await page.locator('.export-mode-switch button').first().click();
  await expect(summary(page)).toHaveText('MP4 · 1 blocker');
  await expect(page.locator('.export-check-item')).toHaveCount(1);
  await expect(page.locator('.export-check-item')).toContainText('Add text to at least one caption');
  await expect(page.getByRole('button', { name: 'Render captioned video' })).toBeDisabled();
  await wording.fill('សួស្តី');
  await expect(summary(page)).toHaveText('MP4 · No caption blockers');
  await expect(page.getByRole('button', { name: 'Render captioned video' })).toBeEnabled();
  await page.locator('.export-mode-switch button').last().click();
  await expect(summary(page)).toHaveText('SRT · No caption blockers');
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
});

test('the full output breakdown stays above the sticky footer on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await openHighlighted(page);
  await stage(page, 'export').click();
  await expect(summary(page)).toContainText('2 caption checks · 3 word timing checks');
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => summary(page).evaluate(el => {
    const rect = el.getBoundingClientRect();
    return [rect.top + 3, rect.bottom - 3].every(y => el.contains(document.elementFromPoint(rect.left + rect.width / 2, y)));
  })).toBe(true);
});

test('Khmer Review and output counts wrap at a narrow desktop width', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openHighlighted(page, 'km');
  await stage(page, 'review').click();
  await expect(page.locator('#review-remaining')).toHaveText('នៅសល់ 2 ឃ្លាដែលបានសម្គាល់');
  await stage(page, 'export').click();
  await expect(summary(page)).toContainText('ចំណុចគួរពិនិត្យ 5');
  await expect(summary(page)).toContainText('ពិនិត្យអក្សររត់ 2 ចំណុច · ពិនិត្យពេលវេលាតាមពាក្យ 3 ចំណុច');
  await page.evaluate(() => document.fonts.ready);
  expect(await summary(page).evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await page.locator('.export-mode-switch button').last().click();
  await expect(summary(page)).toContainText('SRT');
  await expect(summary(page)).toContainText('ចំណុចគួរពិនិត្យ 2');
  await expect(summary(page)).not.toContainText('ពេលវេលាតាមពាក្យ');
});
