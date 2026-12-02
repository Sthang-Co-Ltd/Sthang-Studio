import { test as base, expect } from '@playwright/test';
import { createCaptionData, hydrateCaptionWordTimings } from '@kcs/shared';
import { cleanFixtures, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';
import { closeOwnedBrowserContext } from './owned-browser-routes.mjs';

const test = base.extend({ context: async ({ context }, use) => {
  try { await use(context); } finally { await closeOwnedBrowserContext(context); }
} });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

let state: FixtureState;
test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);
test.beforeEach(async ({ page }) => {
  state = await installFixture(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('editing and unlocking legacy twins affect only the addressed row and save both originals by index', async ({ page }) => {
  const project = state.projects[0];
  project.captions[1].id = project.captions[0].id;
  project.captions[1].textLocked = true;
  const twin = structuredClone(project.captions[1]);
  await openProject(page);
  const first = page.getByLabel('Caption 1 text', { exact: true });
  const second = page.getByLabel('Caption 2 text', { exact: true });
  await first.fill('Edited first caption');
  await first.press('Tab');
  await expect.poll(() => state.projects[0].captions[0].text).toBe('Edited first caption');
  expect(state.projects[0].captions[1]).toMatchObject({ ...twin });
  await expect(second).toHaveValue(twin.text);
  await page.getByRole('group', { name: 'Caption 2', exact: true }).locator('.row-more').click();
  await expect(page.getByRole('menu')).toHaveCount(1);
  await page.getByRole('menuitem', { name: 'Unlock text', exact: true }).click();
  await second.fill('Edited second caption');
  await second.press('Tab');
  await expect.poll(() => state.projects[0].captions[1].text).toBe('Edited second caption');
  await expect(first).toHaveValue('Edited first caption');
});

test('a draft typed during regrouping cannot autosave over the accepted grouping', async ({ page }) => {
  const gate = deferred();
  let started = false;
  await page.route('**/api/projects/landscape/resegment', async route => {
    started = true;
    await gate.promise;
    const project = state.projects[0];
    project.captions = [{ ...project.captions[0], text: 'Regrouped on disk' }];
    project.updatedAt = '2026-01-02T00:00:00.000Z';
    return route.fulfill({ json: project });
  });
  try {
    await openProject(page);
    await page.getByRole('button', { name: 'Caption grouping', exact: true }).click();
    await page.getByRole('button', { name: 'Apply grouping', exact: true }).click();
    await expect.poll(() => started).toBe(true);
    const field = page.getByLabel('Caption 1 text', { exact: true });
    await field.fill('Later local edit');
    gate.resolve();
    await expect(page.getByText(/Grouping was saved/)).toBeVisible();
    await field.press('Tab');
    await expect(page.locator('.toast-stack .save-failure')).toBeVisible();
    expect(state.requests.filter(r => r.method === 'PUT' && r.path.endsWith('/captions'))).toEqual([]);
    expect(state.projects[0].captions[0].text).toBe('Regrouped on disk');
    await expect(field).toHaveValue('Later local edit');
  } finally { gate.resolve(); }
});

test('Review preference rejection rolls back only its control and reports a localized error', async ({ page }) => {
  const gate = deferred();
  let saving = false;
  await page.route('**/api/profile', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    if (!('autoLoopReview' in route.request().postDataJSON().preferences)) return route.fallback();
    saving = true;
    await gate.promise;
    return route.fulfill({ status: 500, json: { error: 'raw profile failure detail' } });
  });
  try {
    await openProject(page);
    await page.locator('.stage-rail').getByRole('button', { name: /^Review/ }).click();
    await page.getByText('More review options', { exact: true }).click();
    const loop = page.getByLabel('Tight loop', { exact: true });
    await loop.check();
    await expect.poll(() => saving).toBe(true);
    await expect(loop).toBeChecked();
    const focus = page.getByLabel('Review focus', { exact: true });
    await focus.selectOption('off');
    await expect.poll(() => state.profile.preferences.reviewFocusMode).toBe('off');
    gate.resolve();
    await expect(loop).not.toBeChecked();
    await expect(page.locator('.toast-stack')).toContainText('Could not save this preference.');
    await expect(page.locator('.toast-stack')).not.toContainText('raw profile failure detail');
    await expect(focus).toHaveValue('off');
  } finally { gate.resolve(); }
});

test('closing Fine timing aborts the outstanding WAV read and skips the refresh retry', async ({ page }) => {
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch;
    const reads: Array<{ refresh: boolean; signal?: AbortSignal | null }> = [];
    Object.assign(window, { waveformReads: reads });
    window.fetch = function(input, init) {
      if (!String(input).includes('normalized-audio.wav')) return fetchOriginal.call(window, input, init);
      reads.push({ refresh: String(input).includes('refresh=1'), signal: init?.signal });
      return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
    };
  });
  await openProject(page);
  await page.getByRole('button', { name: 'Fine timing', exact: true }).click();
  const reads = () => page.evaluate(() => (window as unknown as { waveformReads: Array<{ refresh: boolean; signal?: AbortSignal }> })
    .waveformReads.map(read => ({ refresh: read.refresh, aborted: read.signal?.aborted })));
  await expect.poll(async () => (await reads()).some(r => r.aborted === false)).toBe(true);
  await page.getByRole('button', { name: 'Close tool', exact: true }).click();
  await expect.poll(async () => (await reads()).every(r => r.aborted && !r.refresh)).toBe(true);
});

test('styled handoff rejects an appearance changed after export opens', async ({ page }) => {
  const project = state.projects[0];
  let exports = 0;
  await page.route('**/check-layout', route => route.fulfill({ json: { status: 'passed', width: 640, height: 360, issues: [] } }));
  await page.route('**/api/caption-handoff/*/export-history', route => route.fulfill({ json: [] }));
  await page.route('**/api/caption-handoff/*/summary', route => route.fulfill({ json: {
    revision: 'a'.repeat(64), media: { filename: project.media.filename, size: project.media.size },
    snapshot: createCaptionData({ captions: hydrateCaptionWordTimings(project).captions,
      appearance: { ...project.captionAppearance, textColor: '#AB1234' } }),
  } }));
  await page.route('**/api/caption-handoff/*/export', route => { exports++; return route.fulfill({ body: '' }); });
  await openProject(page);
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('button', { name: /Captions file/ }).click();
  await page.locator('.handoff-advanced summary').first().click();
  await page.getByRole('button', { name: /^ASS\b/ }).click();
  await page.getByRole('button', { name: 'Download ASS', exact: true }).click();
  await expect(page.locator('.toast-stack')).toContainText('The saved caption appearance changed.');
  expect(exports).toBe(0);
});

test('Review loops a caption ending at the native video boundary and yields after leaving Review', async ({ page }) => {
  const project = state.projects[0];
  project.captions = [{ ...project.captions[0], startMs: 3500, endMs: 4000 }];
  state.profile.preferences.autoLoopReview = true;
  await openProject(page);
  await page.locator('.stage-rail').getByRole('button', { name: /^Review/ }).click();
  const replay = page.getByRole('button', { name: 'Replay', exact: true });
  await expect(replay).toBeVisible();
  const media = page.locator('.media-stage video');
  await media.evaluate((video: HTMLVideoElement) => {
    video.dataset.loops = '0';
    video.addEventListener('seeking', () => {
      if (Math.abs(video.currentTime - 3.4) < 0.08) video.dataset.loops = String(Number(video.dataset.loops) + 1);
    });
  });
  await replay.click();
  await expect.poll(() => media.evaluate((video: HTMLVideoElement) => Number(video.dataset.loops))).toBeGreaterThanOrEqual(3);
  await page.getByRole('button', { name: 'Captions', exact: true }).click();
  await media.evaluate(async (video: HTMLVideoElement) => { video.currentTime = 3.8; await video.play(); });
  await expect.poll(() => media.evaluate((video: HTMLVideoElement) => video.ended)).toBe(true);
});

test('a failed waveform preference restores the displayed mode and a later choice can save', async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/profile', route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    if (++attempts === 1) return route.fulfill({ status: 503, json: {} });
    return route.fallback();
  });
  await openProject(page);
  await page.getByRole('button', { name: 'Fine timing', exact: true }).click();
  await page.getByText('Snapping, playback speed and display', { exact: true }).click();
  const spectrum = page.getByRole('button', { name: 'Spectrum overview', exact: true });
  await spectrum.click();
  await expect(page.locator('.toast-stack')).toContainText('Could not save this preference.');
  await expect(page.getByRole('button', { name: 'Waveform', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await spectrum.click();
  await expect.poll(() => state.profile.preferences.waveformMode).toBe('spectrum');
  await expect(spectrum).toHaveAttribute('aria-pressed', 'true');
});
