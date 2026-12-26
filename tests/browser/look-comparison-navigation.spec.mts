import type { Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { cleanFixtures, deferredPreview, fixtureMedia, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);

const compare = (page: Page) => page.getByRole('button', { name: 'Compare looks', exact: true });
const still = (page: Page) => page.locator('.media-stage .look-comparison-stage img');
const native = (page: Page) => page.locator('.native-caption-image');

async function openAppearance(page: Page, motionPreset: 'none' | 'rise' = 'none') {
  const state = await installFixture(page);
  state.native = true;
  Object.assign(state.projects[0].captionAppearance!, { textColor: '#65D1C3', motionPreset });
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  await expect(native(page)).toBeVisible();
  await expect(page.locator('video')).toHaveJSProperty('seeking', false);
  return state;
}

async function expectDismissed(page: Page) {
  await expect(page.locator('.look-comparison, .look-comparison-stage, .look-comparison-badge')).toHaveCount(0);
}

function expectNoSaves(state: FixtureState) {
  expect(state.requests.filter(r => r.method === 'PUT' && r.path.endsWith('/appearance'))).toEqual([]);
}

test('switching directly from a candidate to Export renders the saved appearance', async ({ page }) => {
  const state = await openAppearance(page);
  const saved = structuredClone(state.projects[0].captionAppearance);
  const original = await native(page).getAttribute('src');
  await compare(page).click();
  await page.locator('.look-comparison select').selectOption('solid-box');
  await expect(still(page)).toBeVisible();
  expect(await still(page).getAttribute('src')).not.toBe(original);
  await page.locator('[data-stage=export]').press('Enter');
  await expectDismissed(page);
  await expect(native(page)).toBeVisible();
  await expect(native(page)).toHaveAttribute('src', original!);
  await page.getByRole('button', { name: 'Render captioned video', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Render anyway' }).click();
  await expect.poll(() => state.jobs.length).toBe(1);
  const admission = state.requests.find(r => r.method === 'POST' && r.path === '/api/video-export/landscape/jobs');
  expect(admission?.body.appearance).toEqual(saved);
  expectNoSaves(state);
});

async function replaceSource(page: Page, state: FixtureState) {
  const filename = 'regraded.mp4';
  const buffer = fixtureMedia();
  await page.route('**/api/projects/landscape/replace-media', route => {
    const current = state.projects[0];
    const media = { ...current.media, filename, originalName: filename, url: '/media/' + filename, size: buffer.length };
    state.projects[0] = { ...current, media, updatedAt: '2026-02-01T00:00:00.000Z' };
    return route.fulfill({ json: state.projects[0] });
  });
  await page.getByLabel('Open project tools', { exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: /^Replace media/ }).click();
  await (await chooser).setFiles({ name: filename, mimeType: 'video/mp4', buffer });
  const dialog = page.getByRole('dialog', { name: 'Replace media', exact: true });
  await dialog.getByRole('button', { name: 'Replace and keep captions', exact: true }).click();
  await expect(dialog).toBeHidden();
}

for (const target of ['another project', 'replacement media'] as const) {
  test(`a pending look cannot follow playback into ${target}`, async ({ page }) => {
    const state = await openAppearance(page);
    const saved = structuredClone(state.projects.map(project => project.captionAppearance));
    const video = page.locator('video');
    await video.evaluate((el: HTMLVideoElement) => { el.playbackRate = 0.25; return el.play(); });
    await compare(page).click();
    await expect(video).toHaveJSProperty('paused', true);
    const starts = await page.evaluateHandle(() => {
      const sources: string[] = [];
      document.addEventListener('play', e => { if (e.target instanceof HTMLVideoElement) sources.push(e.target.currentSrc); }, true);
      return sources;
    });
    const gate = deferredPreview();
    state.previewHold = async body => { if (body.appearance.backgroundEnabled) await gate.promise; };
    try {
      const pending = page.waitForRequest(r => r.url().endsWith('/preview') && r.postDataJSON().appearance.backgroundEnabled);
      await page.locator('.look-comparison select').selectOption('solid-box');
      const old = await pending;
      await expect(page.locator('.look-comparison-stage')).toHaveAttribute('aria-busy', 'true');
      await expect(still(page)).toHaveCount(0);
      if (target === 'another project') {
        await page.getByRole('button', { name: 'Back to Home', exact: true }).click();
        await page.getByRole('button', { name: /Audit second/ }).click();
      } else await replaceSource(page, state);
      const destination = state.projects[target === 'another project' ? 1 : 0];
      await expect(video).toHaveAttribute('src', destination.media.url);
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThanOrEqual(2);
      gate.resolve();
      expect(await old.response()).toBeNull();
      if (target === 'another project') {
        await video.evaluate((el: HTMLVideoElement) => { el.currentTime = 0.5; });
        await page.locator('[data-stage=appearance]').click();
      }
      await expect(compare(page)).toBeVisible();
      await expect(native(page)).toHaveAttribute('alt', destination.captions[0].text);
      await expect(page.getByLabel('Text color', { exact: true })).toHaveValue(destination.captionAppearance!.textColor.toLowerCase());
      await expectDismissed(page);
      await expect(video).toHaveJSProperty('paused', true);
      expect(await starts.jsonValue()).toEqual([]);
      expect(state.projects.map(project => project.captionAppearance)).toEqual(saved);
      expectNoSaves(state);
    } finally { gate.resolve(); }
  });
}

test('native seek and Play each dismiss comparison without taking back focus or position', async ({ page }) => {
  const state = await openAppearance(page);
  const video = page.locator('video');
  await video.evaluate((el: HTMLVideoElement) => { el.playbackRate = 0.25; return el.play(); });
  await compare(page).click();
  await expect(still(page)).toBeVisible();
  await video.focus();
  await video.evaluate((el: HTMLVideoElement) => { el.currentTime = 1.6; });
  await expectDismissed(page);
  await expect(native(page)).toHaveAttribute('alt', state.projects[0].captions[1].text);
  await expect(video).toBeFocused();
  await expect(video).toHaveJSProperty('paused', true);
  await expect(video).toHaveJSProperty('currentTime', 1.6);
  await compare(page).click();
  await expect(still(page)).toBeVisible();
  await video.press('Space');
  await expectDismissed(page);
  await expect(video).toBeFocused();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(1.65);
  await expect(video).toHaveJSProperty('paused', false);
  expectNoSaves(state);
});

test('opening Compare while Replay prepares retires the pending playback', async ({ page }) => {
  const state = await openAppearance(page, 'rise');
  const gate = deferredPreview();
  state.previewHold = async body => { if (body.appearance.motionPreset === 'rise') await gate.promise; };
  try {
    const pending = page.waitForRequest(r => r.url().endsWith('/preview') && r.postDataJSON().timesMs.length > 1);
    await page.getByRole('button', { name: 'Replay effect', exact: true }).click();
    const replay = await pending;
    await expect(page.getByRole('button', { name: 'Cancel preparation', exact: true })).toBeVisible();
    await compare(page).click();
    await expect(still(page)).toBeVisible();
    gate.resolve();
    expect(await replay.response()).toBeNull();
    await page.getByRole('button', { name: 'Close comparison', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Replay effect', exact: true })).toBeEnabled();
    await expect(page.locator('video')).toHaveJSProperty('paused', true);
    await expect(page.locator('video')).toHaveJSProperty('currentTime', 0.5);
    expectNoSaves(state);
  } finally { gate.resolve(); }
});
