import { expect, test } from '@playwright/test';
import { cleanFixtures, installFixture, openProject, prepareFixtures } from './fixtures.mjs';
import { expectCaptionWindow, scrollToCaption } from './caption-window.mjs';
test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);
const phrase = 'សួស្តី នេះជាចំណងជើងសាកល្បង';
for (const [width, height] of [[1920,1080], [1440,1000], [1280,720], [1200,800], [390,844]]) {
  test(`large Khmer caption window at ${width}x${height}`, async ({ page }, info) => {
    const state = await installFixture(page);
    const project = state.projects[0];
    project.captions = Array.from({ length: 5000 }, (_, i) => ({
      id: 'window-' + i, text: i % 3 === 0 ? phrase + '\n' + phrase : phrase,
      startMs: i * 1000, endMs: i * 1000 + 900, approved: i % 4 === 0, timingSource: 'manual',
    }));
    project.transcript = null;
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openProject(page);
    await expectCaptionWindow(page, 5000);
    const first = page.getByRole('textbox', { name: 'Caption 1 text', exact: true });
    await first.focus();
    await first.evaluate((node: HTMLTextAreaElement) => {
      node.setSelectionRange(3, 5);
      (window as any).__composingField = node;
      node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'កម្ពុជា' }));
    });
    await scrollToCaption(page, 4500);
    await expect(first).toBeFocused();
    expect(await first.evaluate((node: HTMLTextAreaElement) => [node === (window as any).__composingField, node.selectionStart, node.selectionEnd])).toEqual([true, 3, 5]);
    const offsetDrift = await page.locator('.caption-list').evaluate(async list => {
      const rows = [...list.querySelectorAll<HTMLElement>('.caption-row')];
      const top = list.getBoundingClientRect().top;
      const anchor = rows.find(row => row.getBoundingClientRect().bottom > top)!;
      const before = anchor.getBoundingClientRect().top;
      const pinned = rows[0];
      const original = pinned.getBoundingClientRect().height;
      for (const extra of [45, 120, 65]) {
        pinned.style.minHeight = original + extra + 'px';
        await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
        if (Math.abs(anchor.getBoundingClientRect().top - before) > 1) return anchor.getBoundingClientRect().top - before;
      }
      return anchor.getBoundingClientRect().top - before;
    });
    expect(Math.abs(offsetDrift)).toBeLessThanOrEqual(1);
    await first.dispatchEvent('compositionend', { data: '' });
    await first.evaluate((node: HTMLTextAreaElement) => node.blur());
    const cue = page.locator('[data-caption-id="window-4499"]');
    await cue.locator('textarea').click();
    const geometry = await cue.evaluate(row => {
      const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
      const text = box('textarea'), actions = box('.row-actions');
      return { overlap: text.top < actions.bottom && text.bottom > actions.top && text.right > actions.left,
        fieldWidth: text.width };
    });
    expect(geometry.overlap).toBe(false);
    expect(geometry.fieldWidth).toBeGreaterThan(50);
    await expect(cue.locator('.row-approve')).toBeInViewport();
    await expect(cue.locator('.row-more')).toBeInViewport();
    await expectCaptionWindow(page, 5000);
    await page.screenshot({ path: info.outputPath(`editor-${width}x${height}.png`) });
  });
}

test('native media-clock follow seeks an offscreen cue and yields to manual scrolling', async ({ page }) => {
  const state = await installFixture(page);
  const project = state.projects[0];
  project.transcript = null;
  // Real four-second media. Earlier overlapping cues have ended at the seek.
  project.captions = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i), text: phrase, approved: true, timingSource: 'manual',
    startMs: i < 4499 ? 0 : 2000 + (i - 4499) * 1000,
    endMs: i < 4499 ? 800 : 2800 + (i - 4499) * 1000,
  }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openProject(page);
  const follow = page.locator('.panel-tool[aria-pressed]');
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await page.locator('video').evaluate((video: HTMLVideoElement) => { video.currentTime = 2.15; });
  const target = page.locator('.caption-row.active[data-caption-id="4499"]');
  await expect(target).toBeInViewport();
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.caption-list').dispatchEvent('wheel', { deltaY: 600 });
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await scrollToCaption(page, 501);
  const viewport = page.locator('.caption-list');
  const before = await viewport.evaluate(list => list.scrollTop);
  await page.locator('video').evaluate((video: HTMLVideoElement) => { video.currentTime = 3.15; });
  await expect.poll(() => viewport.evaluate(list => list.scrollTop)).toBe(before);
  await follow.click();
  await expect(page.locator('.caption-row.active[data-caption-id="4500"]')).toBeInViewport();
});

test('an invalid timestamp survives eviction and Tab from a pinned field follows caption order', async ({ page }) => {
  const state = await installFixture(page);
  state.projects[0].captions = Array.from({ length: 500 }, (_, i) => ({
    id: String(i), text: phrase, startMs: i * 1000, endMs: i * 1000 + 900, timingSource: 'manual',
  }));
  await openProject(page);
  const invalid = page.getByLabel('Caption 2 start time', { exact: true });
  await invalid.fill('unfinished');
  await page.getByLabel('Caption 3 text', { exact: true }).focus();
  await expect(invalid).toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('button', {name:'More actions for caption 3', exact:true}).focus();
  await scrollToCaption(page, 450);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Caption 4 start time', { exact:true })).toBeFocused();
  await scrollToCaption(page, 450);
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', {name:'More actions for caption 3', exact:true})).toBeFocused();
  await scrollToCaption(page, 450);
  await page.getByLabel('Caption 450 text', {exact:true}).focus();
  await expect(invalid).toHaveCount(0);
  await scrollToCaption(page, 2);
  await expect(invalid).toHaveValue('unfinished');
  await expect(invalid).toHaveAttribute('aria-invalid', 'true');
  await invalid.press('Escape');
  await expect(invalid).not.toHaveAttribute('aria-invalid', 'true');
});

test('an evicted invalid time uses the current neighbor bounds when it returns', async ({ page }) => {
  const state = await installFixture(page);
  state.projects[0].captions = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), text: phrase, startMs: i * 1000, endMs: i * 1000 + 900, timingSource: 'manual',
  }));
  await openProject(page);
  const start = page.getByLabel('Caption 2 start time', { exact: true });
  await start.fill('0.850');
  const end = page.getByLabel('Caption 1 end time', { exact: true });
  await end.focus();
  await expect(start).toHaveAttribute('aria-invalid', 'true');
  await end.fill('0.800');
  await end.press('Enter');
  await scrollToCaption(page, 90);
  await page.getByLabel('Caption 90 text', { exact: true }).focus();
  await expect(start).toHaveCount(0);
  await scrollToCaption(page, 2);
  await expect(start).toHaveValue('0.850');
  await expect(start).not.toHaveAttribute('aria-invalid', 'true');
  expect(state.projects[0].captions[1].startMs).toBe(1000);
  await start.press('Enter');
  await expect(start).toHaveValue('00:00.850');
});

test('Find offers numbered jumps only for unambiguous matches and a quoted ID supports outside menu dismissal', async ({ page }) => {
  const state = await installFixture(page);
  const captions = state.projects[0].captions;
  captions[0].id = captions[1].id = 'repeated';
  captions[2].id = 'quoted"]';
  for (const cue of captions) cue.text = phrase;
  await openProject(page);
  await page.keyboard.press('Control+f');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Find', { exact: true }).fill(phrase);
  await expect(dialog.locator('.find-preview-row')).toHaveCount(3);
  await expect(dialog.locator('.find-caption-jump')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Go to caption 3', exact: true }).press('Enter');
  const trigger = page.getByRole('button', { name: 'More actions for caption 3', exact: true });
  await trigger.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.getByLabel('Caption 3 text', { exact: true }).click();
  await expect(page.getByRole('menu')).toBeHidden();
});

test('a scrollbar drag immediately after an upward playback jump owns the viewport', async ({ page }) => {
  const state = await installFixture(page);
  state.projects[0].transcript = null;
  state.projects[0].captions = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i), text: phrase, approved: true, timingSource: 'manual',
    startMs: i < 4999 ? 0 : 2000, endMs: i < 4999 ? 800 : 2800,
  }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openProject(page);
  const follow = page.locator('.panel-tool[aria-pressed]');
  const video = page.locator('video');
  await video.evaluate((node: HTMLVideoElement) => { node.currentTime = 2.2; });
  await expect(page.locator('.caption-row.active[data-caption-id="4999"]')).toBeInViewport();
  // Intervene on the very first scroll event of the reverse jump, before
  // Playwright actionability waits or ResizeObserver can hide the race.
  await page.locator('.caption-list').evaluate((list: HTMLElement) => {
    list.addEventListener('scroll', function drag() {
      if (list.scrollTop > 1000) return;
      list.removeEventListener('scroll', drag);
      list.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      list.scrollTop = 5000;
      list.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
  });
  await video.evaluate((node: HTMLVideoElement) => { node.currentTime = 0.4; });
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await video.evaluate((node: HTMLVideoElement) => { node.currentTime = 2.2; });
  await expect(page.locator('.caption-row.active[data-caption-id="4999"]')).not.toBeInViewport();
});


for (const sameTiming of [true, false]) test(`evicting legacy duplicate IDs does not share an invalid timestamp (same timing: ${sameTiming})`, async ({ page }) => {
  const state = await installFixture(page);
  const project = state.projects[0];
  project.captions = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), text: phrase, startMs: i * 1000, endMs: i * 1000 + 900, timingSource: 'manual',
  }));
  const captions = project.captions;
  captions[5] = { ...(sameTiming ? captions[4] : captions[5]), id: captions[4].id };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openProject(page);
  const first = page.locator('[data-row-key="0:4"] input').first();
  const twin = page.locator('[data-row-key="1:4"] input').first();
  await first.fill('unfinished');
  await page.getByLabel('Caption 4 text', { exact: true }).focus();
  await expect(first).toHaveAttribute('aria-invalid', 'true');
  await expect(twin).not.toHaveAttribute('aria-invalid', 'true');
  await scrollToCaption(page, 90);
  await page.getByLabel('Caption 90 text', { exact: true }).focus();
  await expect(first).toHaveCount(0);
  await expect(twin).toHaveCount(0);
  await scrollToCaption(page, 5);
  // Ambiguous IDs cannot safely own persisted drafts across remounts.
  await expect(first).toHaveValue('00:04.000');
  await expect(twin).toHaveValue(sameTiming ? '00:04.000' : '00:05.000');
  await expect(twin).not.toHaveAttribute('aria-invalid', 'true');
});

test('Find focuses a distant cue with Follow off without offering an unaddressable cue jump', async ({ page }) => {
  const state = await installFixture(page);
  const project = state.projects[0];
  project.captions = Array.from({ length: 500 }, (_, i) => ({
    id: i === 448 ? '' : String(i), text: i === 448 || i === 449 ? 'Needle' : phrase,
    startMs: i < 449 ? 0 : 2000 + (i - 449) * 1000,
    endMs: i < 449 ? 800 : 2850 + (i - 449) * 1000, timingSource: 'manual',
  }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openProject(page);
  await page.locator('.caption-list').dispatchEvent('wheel', { deltaY: 100 });
  const follow = page.locator('.panel-tool[aria-pressed]');
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Control+f');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Find', { exact: true }).fill('Needle');
  await expect(dialog.locator('.find-preview-row')).toHaveCount(2);
  await expect(dialog.getByRole('button', { name: 'Go to caption 449', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Go to caption 450', exact: true }).press('Enter');
  const row = page.locator('.caption-row[data-caption-id="449"]');
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBeCloseTo(2, 1);
});
