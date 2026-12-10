import type { Page, Route } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { createHash } from 'node:crypto';
import { exportContentBasis } from '@kcs/shared';
import { cleanFixtures, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);
let state: FixtureState;
test.beforeEach(async ({ page }) => { state = await installFixture(page); });
const checks = (page: Page) => page.getByRole('region', { name: 'Check before export' });
const renderButton = (page: Page) => page.getByRole('button', { name: 'Render captioned video', exact: true });
async function openExport(page: Page) {
  await openProject(page);
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  await expect(checks(page)).toBeVisible();
}
async function showIssues(page: Page) {
  const details = page.locator('.export-check-details');
  if (!(await details.evaluate((element: HTMLDetailsElement) => element.open))) await details.locator('summary').click();
}
async function captionsMode(page: Page) {
  await page.getByRole('group', { name: 'Export type' }).getByRole('button', { name: /Captions file/ }).click();
}
async function videoMode(page: Page) {
  await page.getByRole('group', { name: 'Export type' }).getByRole('button', { name: /Captioned video/ }).click();
}
async function advancedFormats(page: Page) {
  const details = page.locator('.handoff-advanced');
  if (!(await details.evaluate((element: HTMLDetailsElement) => element.open))) await details.locator('summary').click();
}
async function assMode(page: Page) {
  await captionsMode(page); await advancedFormats(page);
  await page.getByRole('group', { name: 'Advanced caption format' }).getByRole('button', { name: /^ASS\b/ }).click();
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const passed = { status: 'passed', width: 640, height: 360, issues: [] };
const blocked = { status: 'blocked', width: 640, height: 360, issues: [
  { code: 'caption-overflow', captionIds: ['c1', 'c2'], message: 'These captions overlap and their combined layout extends outside the frame.' },
] };

test('caption repair selects and seeks the exact issue and returns with output choices', async ({ page }) => {
  await openExport(page);
  await page.getByLabel('Resolution', { exact: true }).selectOption('720p');
  await page.getByLabel('Frame rate', { exact: true }).selectOption('30');
  await page.getByRole('button', { name: 'High quality', exact: true }).click();
  await page.getByText('Advanced video settings', { exact: true }).click();
  await page.getByLabel('Custom bitrate (Mbps)', { exact: true }).fill('11');
  await captionsMode(page);
  await page.getByLabel('Caption destination', { exact: true }).selectOption('premiere');
  await advancedFormats(page);
  await page.getByRole('button', { name: /^WebVTT/ }).click();
  await showIssues(page);
  await checks(page).getByRole('button', { name: 'Go to caption 2', exact: true }).click();
  await expect(page.locator('[data-caption-id="c2"]')).toHaveClass(/selected/);
  await expect(page.getByLabel('Caption 2 text', { exact: true })).toBeFocused();
  await expect.poll(() => page.locator('video').evaluate((video: HTMLVideoElement) => Math.round(video.currentTime * 1000))).toBe(1200);
  await expect(page.getByRole('region', { name: 'Export review', exact: true })).toContainText('Caption 2');
  expect(await page.locator('video').evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
  await page.getByRole('button', { name: 'Back to export', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Check before export' })).toBeFocused();
  await expect(page.getByLabel('Caption destination', { exact: true })).toHaveValue('premiere');
  await expect(page.getByRole('button', { name: 'Download VTT', exact: true })).toBeVisible();
  await videoMode(page);
  await expect(page.getByLabel('Resolution', { exact: true })).toHaveValue('720p');
  await expect(page.getByLabel('Frame rate', { exact: true })).toHaveValue('30');
  await expect(page.getByRole('button', { name: 'High quality', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Custom bitrate (Mbps)', { exact: true })).toHaveValue('11');
});

test('word-file blockers open the selected caption in Word timing while SRT stays available', async ({ page }) => {
  state.projects[0].transcript!.tokens = [];
  for (const caption of state.projects[0].captions) delete caption.wordTiming;
  await openExport(page); await captionsMode(page); await advancedFormats(page);
  await page.getByRole('button', { name: /^One word per caption \(SRT\)/ }).click();
  await expect(page.getByRole('button', { name: 'Download WORD SRT', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
  const second = checks(page).locator('.export-check-item').filter({ hasText: 'Word timing needs review' })
    .filter({ has: page.getByRole('button', { name: 'Go to caption 2', exact: true }) });
  await second.getByRole('button', { name: 'Go to caption 2', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Word timing', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-caption-id="c2"]')).toHaveClass(/selected/);
  await expect(page.locator('video')).toBeVisible();
  await page.getByRole('button', { name: 'Back to export', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Download WORD SRT', exact: true })).toBeDisabled();
});

test('native overlap results identify both captions, preserve plain SRT, and become stale after appearance repair', async ({ page }) => {
  let body: any;
  await page.route('**/api/video-export/*/check-layout', async (route) => { body = route.request().postDataJSON(); await route.fulfill({ json: blocked }); });
  await openExport(page);
  expect(body).toBeUndefined();
  await page.getByRole('button', { name: 'Check layout', exact: true }).click();
  await expect(checks(page)).toContainText('Layout needs attention');
  expect(body.captions.map((cue: any) => cue.id)).toEqual(['c1', 'c2', 'c3']);
  expect(body.expectedMedia).toEqual({ filename: 'landscape.mp4', size: 5000 });
  await expect(renderButton(page)).toBeDisabled();
  await captionsMode(page);
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
  await expect(checks(page)).not.toContainText('combined layout');
  await videoMode(page);
  const overlap = checks(page).locator('.export-check-item').filter({ hasText: 'combined layout' });
  await expect(overlap.getByRole('button', { name: 'Go to caption 1', exact: true })).toBeVisible();
  await overlap.getByRole('button', { name: 'Go to caption 2', exact: true }).click();
  await expect(page.getByLabel('Khmer font', { exact: true })).toBeVisible();
  await expect(page.locator('[data-caption-id="c2"]')).toHaveClass(/selected/);
  await page.getByLabel(/^Size /).fill('58');
  await expect(page.getByText('Saved automatically', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to export', exact: true }).click();
  await expect(checks(page)).toContainText('Layout changed. Check again.');
  await expect(checks(page)).toContainText('Previous layout finding · recheck needed');
  expect(state.jobs).toHaveLength(0);
});

test('a phone layout check reveals the blocker and repair together and respects newer focus', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const response = deferred();
  await page.route('**/api/video-export/*/check-layout', async (route) => {
    await response.promise;
    await route.fulfill({ json: blocked });
  });
  await openExport(page);
  await checks(page).getByRole('button', { name: 'Check layout', exact: true }).click();
  const resolution = page.getByLabel('Resolution', { exact: true });
  try { await resolution.focus(); } finally { response.resolve(); }
  const blocker = checks(page).locator('[data-severity="blocker"]').first();
  await expect(blocker).toBeVisible();
  await expect(resolution).toBeFocused();

  await checks(page).getByRole('button', { name: 'Recheck layout', exact: true }).click();
  const title = blocker.locator('.export-check-title strong');
  await expect(title).toBeFocused();
  const repair = blocker.getByRole('button').first();
  for (const target of [title, repair]) {
    expect(await target.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  }
  await page.keyboard.press('Tab');
  await expect(repair).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Khmer font', { exact: true })).toBeVisible();
});

test('successful checks become stale after caption and resolution edits', async ({ page }) => {
  await page.route('**/api/video-export/*/check-layout', (route) => route.fulfill({ json: passed }));
  await openExport(page);
  await page.getByRole('button', { name: 'Check layout', exact: true }).click();
  await expect(checks(page)).toContainText('Layout fits the checked frame');
  await page.getByLabel('Caption 1 text', { exact: true }).fill('New ខ្មែរ wording');
  await expect(checks(page)).toContainText('Layout changed. Check again.');
  await page.getByRole('button', { name: 'Recheck layout', exact: true }).click();
  await expect(checks(page)).toContainText('Layout fits the checked frame');
  await page.getByLabel('Resolution', { exact: true }).selectOption('720p');
  await expect(checks(page)).toContainText('Layout changed. Check again.');
});

test('late native replies after edit or explicit cancellation cannot claim a clean result', async ({ page }) => {
  for (const cancel of [false, true]) {
    const entered = deferred(); const finish = deferred(); const settled = deferred();
    let requested = false;
    const handler = async (route: Route) => {
      requested = true;
      entered.resolve(); await finish.promise;
      try { await route.fulfill({ json: passed }); } catch { /* Aborted fetch may retire its route. */ }
      finally { settled.resolve(); }
    };
    await page.route('**/api/video-export/*/check-layout', handler);
    try {
      if (!cancel) await openExport(page);
      await checks(page).getByRole('button', { name: /^(Recheck|Check) layout$/ }).click();
      await entered.promise;
      await expect(checks(page)).toContainText('Checking all caption layouts');
      if (cancel) await page.getByRole('button', { name: 'Cancel check', exact: true }).click();
      else await page.getByLabel('Caption 1 text', { exact: true }).fill('Changed while checking');
      finish.resolve(); await settled.promise;
      await expect(checks(page)).not.toContainText('Layout fits the checked frame');
      await expect(checks(page).getByRole('button', { name: /^(Recheck|Check) layout$/ })).toBeEnabled();
      if (cancel) await expect(checks(page)).toContainText('Layout check cancelled');
    } finally { finish.resolve(); if (requested) await settled.promise; await page.unroute('**/api/video-export/*/check-layout', handler); }
  }
});

test('leaving Export cancels pending native work and new editor visits reset choices', async ({ page }) => {
  const entered = deferred(); const finish = deferred(); const settled = deferred();
  let requested = false;
  await page.route('**/api/video-export/*/check-layout', async (route) => {
    requested = true;
    entered.resolve(); await finish.promise;
    try { await route.fulfill({ json: blocked }); } catch { /* Request was cancelled on navigation. */ }
    finally { settled.resolve(); }
  });
  try {
    await openExport(page);
    await page.getByLabel('Resolution', { exact: true }).selectOption('720p');
    await page.getByRole('button', { name: 'Check layout', exact: true }).click();
    await entered.promise;
    await page.getByRole('button', { name: 'Edit appearance', exact: true }).click();
    finish.resolve(); await settled.promise;
    await page.getByRole('button', { name: 'Back to export', exact: true }).click();
    await expect(checks(page)).toContainText('Layout check (optional)');
    await expect(page.getByLabel('Resolution', { exact: true })).toHaveValue('720p');
    await page.getByRole('button', { name: 'Back to Home', exact: true }).click();
    await page.getByRole('button', { name: /Audit second/ }).click();
    await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
    await expect(page.getByLabel('Resolution', { exact: true })).toHaveValue('source');
    await expect(page.getByRole('region', { name: 'Export review', exact: true })).toHaveCount(0);
    await expect(checks(page)).not.toContainText('combined layout');
  } finally { finish.resolve(); if (requested) await settled.promise; }
});

test('a changed resolution during the prerequisite save cancels the old render request', async ({ page }) => {
  state.profile.preferences.autosaveDelayMs = 120000;
  state.projects[0].captions = state.projects[0].captions.map((caption) => ({ ...caption, timingQuality: 'high', approved: true }));
  const entered = deferred(); const finish = deferred(); const settled = deferred();
  let calls = 0;
  await page.route('**/api/projects/landscape/captions', async (route) => {
    calls += 1; entered.resolve(); await finish.promise;
    state.projects[0].captions = route.request().postDataJSON().captions;
    try { await route.fulfill({ json: { project: state.projects[0], correctionsCreated: 0 } }); }
    finally { settled.resolve(); }
  });
  try {
    await openExport(page);
    await page.getByLabel('Caption 1 text', { exact: true }).fill('Edited');
    await renderButton(page).click();
    const confirm = page.getByRole('button', { name: 'Render anyway', exact: true });
    if (await confirm.isVisible()) await confirm.click();
    await entered.promise;
    await page.getByLabel('Resolution', { exact: true }).selectOption('720p');
    finish.resolve(); await settled.promise;
    await expect(renderButton(page)).toBeEnabled();
    expect(calls).toBeGreaterThan(0);
    expect(state.jobs).toHaveLength(0);
  } finally { finish.resolve(); }
});

test('format-specific blockers keep TTML available when SRT cannot preserve a blank line', async ({ page }) => {
  state.projects[0].captions[0].text = 'First\n\nsecond';
  await openExport(page); await captionsMode(page);
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeDisabled();
  await expect(checks(page)).toContainText('blank line');
  await advancedFormats(page);
  await page.getByRole('button', { name: /^TTML/ }).click();
  await expect(page.getByRole('button', { name: 'Download TTML', exact: true })).toBeEnabled();
  await expect(checks(page)).not.toContainText('cannot safely preserve a blank line');
});

test('long issue lists have keyboard pagination and readable mobile touch controls', async ({ page }) => {
  state.native = true;
  state.projects[0].captions = Array.from({ length: 12 }, (_, index) => ({
    id: `many-${index}`, text: `ខ្មែរកម្ពុជា ${index + 1}`, startMs: index * 300, endMs: index * 300 + 250, timingQuality: 'low',
  }));
  state.projects[0].transcript!.tokens = [];
  await openExport(page); await captionsMode(page); await showIssues(page);
  await expect(checks(page).locator('.export-check-item')).toHaveCount(8);
  const firstIssue = checks(page).locator('.export-check-item').first();
  await expect(firstIssue.locator('.export-check-title strong')).toContainText('Timing may be off');
  await expect(firstIssue.getByText('Review suggestion', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Next issues', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Check before export' })).toBeFocused();
  await expect(checks(page).locator('.export-check-item')).toHaveCount(4);
  await expect(page.getByRole('heading', { name: 'Check before export' })).toBeInViewport();
  await page.screenshot({ path: 'test-results/export-caption-repair-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  const target = checks(page).getByRole('button', { name: 'Go to caption 10', exact: true });
  await target.scrollIntoViewIfNeeded();
  expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/export-caption-repair-mobile.png' });
  await target.click();
  await expect(page.getByLabel('Caption 10 text', { exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Back to export', exact: true })).toBeVisible();
});

test('caption-file duration blockers use the same recorded duration as the handoff serializer', async ({ page }) => {
  state.projects[0].transcript!.timing!.audioDurationMs = 2500;
  await openExport(page); await captionsMode(page);
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeDisabled();
  const blocker = checks(page).locator('.export-check-item[data-severity="blocker"]');
  await expect(blocker).toContainText('ends after the supplied media duration');
  await expect(blocker.getByRole('button', { name: 'Go to caption 3', exact: true })).toBeVisible();
});

test('a longer handoff timeline from different media cannot clear the current caption blocker', async ({ page }) => {
  const project = state.projects[0];
  project.transcript!.timing!.audioDurationMs = 2500;
  await page.route('**/api/caption-handoff/*/export-history', route => route.fulfill({ json: {
    entries: [], timeline: { projectId: project.id, durationMs: 12_000, media: { ...project.media, filename: 'earlier.mp4' } },
  } }));
  await openExport(page); await captionsMode(page);
  await page.locator('.export-history summary').click();
  await expect(page.locator('.export-history')).toContainText('No recorded exports');
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeDisabled();
});

test('a confirmed unbounded handoff takes precedence over an older local transcript bound', async ({ page }) => {
  const project = state.projects[0];
  project.transcript!.timing!.audioDurationMs = 2500;
  const saved = structuredClone(project);
  delete saved.transcript!.timing;
  const fingerprint = createHash('sha256').update(exportContentBasis(saved, 'data')).digest('hex');
  await page.route('**/api/caption-handoff/*/export-history', route => route.fulfill({ json: {
    entries: [{ version: 1, format: 'data', fingerprint, preparedAt: '2026-01-01T00:00:00Z' }],
    timeline: { projectId: project.id, media: project.media },
  } }));
  await openExport(page); await captionsMode(page);
  await page.locator('.export-history summary').click();
  await expect(page.locator('.export-history')).toContainText('Matches open project content.');
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
});

test('ASS explains failed appearance loads and retries without blocking SRT', async ({ page }) => {
  await openProject(page);
  let retry = false;
  const entered = deferred(); const finish = deferred();
  const completed: Promise<void>[] = [];
  const handler = async (route: Route) => {
    if (!retry) return route.fulfill({ status: 500, json: { error: 'Synthetic appearance read failure' } });
    const settled = deferred(); completed.push(settled.promise);
    entered.resolve(); await finish.promise;
    try { await route.fulfill({ json: state.projects[0] }); }
    catch (error) { if (!page.isClosed() && route.request().failure()?.errorText !== 'net::ERR_ABORTED') throw error; }
    finally { settled.resolve(); }
  };
  await page.route('**/api/projects/landscape/appearance', handler);
  try {
    await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
    await assMode(page);
    const failure = checks(page).getByRole('alert');
    await expect(failure).toContainText('Could not load the latest saved caption appearance');
    await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeDisabled();
    await expect(checks(page).getByRole('button', { name: 'Check layout', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
    retry = true;
    const recover = failure.getByRole('button', { name: 'Retry appearance load', exact: true });
    await recover.scrollIntoViewIfNeeded();
    await page.screenshot({ path: 'test-results/export-ass-appearance-recovery-desktop.png' });
    await page.setViewportSize({ width: 390, height: 844 });
    await recover.scrollIntoViewIfNeeded();
    expect((await recover.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: 'test-results/export-ass-appearance-recovery-mobile.png' });
    await recover.focus(); await expect(recover).toBeFocused(); await page.keyboard.press('Enter');
    await entered.promise;
    await expect(checks(page)).toContainText('Loading saved caption appearance');
    await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeDisabled();
    await expect(checks(page).getByRole('button', { name: 'Check layout', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
    finish.resolve(); await Promise.all(completed);
    await expect(failure).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeEnabled();
    await expect(checks(page).getByRole('button', { name: 'Check layout', exact: true })).toBeEnabled();
  } finally {
    finish.resolve();
    await page.unroute('**/api/projects/landscape/appearance', handler);
    await Promise.all(completed);
  }
});

test('ASS explains failed appearance saves and recovers the exact edited look', async ({ page }) => {
  await openProject(page);
  await page.locator('.stage-rail').getByRole('button', { name: 'Appearance', exact: true }).click();
  await expect(page.getByLabel('Khmer font', { exact: true })).toBeEnabled();
  state.appearanceFailure = true;
  await page.getByLabel(/^Size /).fill('90');
  await expect(page.locator('.appearance-save-state').getByText('Appearance could not be saved', { exact: true })).toBeVisible();
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  await assMode(page);
  const failure = checks(page).getByRole('alert');
  await expect(failure).toContainText('Your latest caption appearance could not be saved');
  await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeDisabled();
  await expect(checks(page).getByRole('button', { name: 'Check layout', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
  const recover = failure.getByRole('button', { name: 'Retry in Appearance', exact: true });
  await recover.focus(); await expect(recover).toBeFocused(); await page.keyboard.press('Enter');
  await expect(page.getByLabel(/^Size /)).toHaveValue('90');
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  state.appearanceFailure = false;
  const entered = deferred(); const finish = deferred(); const settled = deferred();
  let requested = false;
  const handler = async (route: Route) => {
    if (requested) return route.fallback();
    requested = true; entered.resolve(); await finish.promise;
    state.projects[0].captionAppearance = route.request().postDataJSON().appearance;
    try { await route.fulfill({ json: state.projects[0] }); }
    finally { settled.resolve(); }
  };
  await page.route('**/api/video-export/landscape/appearance', handler);
  try {
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await entered.promise;
    await page.getByRole('button', { name: 'Back to export', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeDisabled();
    await expect(checks(page)).toContainText('Loading saved caption appearance');
    await expect(checks(page).getByRole('button', { name: 'Check layout', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
    finish.resolve(); await settled.promise;
    await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeEnabled();
    await expect(checks(page).getByRole('button', { name: 'Check layout', exact: true })).toBeEnabled();
    await expect(failure).toHaveCount(0);
    expect(state.projects[0].captionAppearance?.fontSize1080).toBe(90);
    let checkedSize: number | undefined;
    await page.route('**/api/video-export/*/check-layout', async (route) => {
      checkedSize = route.request().postDataJSON().appearance.fontSize1080;
      await route.fulfill({ json: passed });
    });
    await checks(page).getByRole('button', { name: 'Check layout', exact: true }).click();
    await expect(checks(page)).toContainText('Layout fits the checked frame');
    expect(checkedSize).toBe(90);
  } finally {
    finish.resolve(); if (requested) await settled.promise;
    await page.unroute('**/api/video-export/landscape/appearance', handler);
  }
});

for (const reply of ['failure', 'old appearance'] as const) {
  test(`a late appearance ${reply} cannot change another project's ASS recovery state`, async ({ page }) => {
    await openProject(page);
    const old = structuredClone(state.projects[0]);
    old.captionAppearance!.fontSize1080 = 103;
    const entered = deferred(); const finish = deferred();
    const completed: Promise<void>[] = [];
    const handler = async (route: Route) => {
      const settled = deferred(); completed.push(settled.promise);
      entered.resolve(); await finish.promise;
      try { await route.fulfill(reply === 'failure'
        ? { status: 500, json: { error: 'Obsolete appearance read failure' } }
        : { json: old }); }
      catch (error) { if (!page.isClosed() && route.request().failure()?.errorText !== 'net::ERR_ABORTED') throw error; }
      finally { settled.resolve(); }
    };
    await page.route('**/api/projects/landscape/appearance', handler);
    try {
      await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
      await entered.promise;
      await assMode(page);
      await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: 'Back to Home', exact: true }).click();
      await page.getByRole('button', { name: /Audit second/ }).click();
      await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
      await assMode(page);
      await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeEnabled();
      finish.resolve(); await Promise.all(completed);
      await expect(checks(page).getByRole('alert')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeEnabled();
      let checkedSize: number | undefined;
      await page.route('**/api/video-export/second/check-layout', async (route) => {
        checkedSize = route.request().postDataJSON().appearance.fontSize1080;
        await route.fulfill({ json: passed });
      });
      await checks(page).getByRole('button', { name: 'Check layout', exact: true }).click();
      await expect(checks(page)).toContainText('Layout fits the checked frame');
      expect(checkedSize).toBe(88);
    } finally {
      finish.resolve();
      await page.unroute('**/api/projects/landscape/appearance', handler);
      await Promise.all(completed);
    }
  });
}

test('ASS rejects an appearance read for changed media until the current source is verified', async ({ page }) => {
  await openProject(page);
  const changed = structuredClone(state.projects[0]);
  changed.media.filename = 'replaced.mp4';
  changed.captionAppearance!.fontSize1080 = 103;
  let current = false;
  const handler = (route: Route) => route.fulfill({ json: current ? state.projects[0] : changed });
  await page.route('**/api/projects/landscape/appearance', handler);
  try {
    await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
    await assMode(page);
    await expect(checks(page).getByRole('alert')).toContainText('source changed');
    await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeDisabled();
    await expect(checks(page).getByRole('button', { name: 'Check layout', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
    current = true;
    await checks(page).getByRole('button', { name: 'Retry appearance load', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Download ASS', exact: true })).toBeEnabled();
    await expect(checks(page).getByRole('alert')).toHaveCount(0);
    let checkedSize: number | undefined;
    await page.route('**/api/video-export/*/check-layout', async (route) => {
      checkedSize = route.request().postDataJSON().appearance.fontSize1080;
      await route.fulfill({ json: passed });
    });
    await checks(page).getByRole('button', { name: 'Check layout', exact: true }).click();
    await expect(checks(page)).toContainText('Layout fits the checked frame');
    expect(checkedSize).toBe(state.projects[0].captionAppearance!.fontSize1080);
    expect(checkedSize).not.toBe(103);
  } finally { await page.unroute('**/api/projects/landscape/appearance', handler); }
});
