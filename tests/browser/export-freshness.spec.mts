import type { Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { createHash } from 'node:crypto';
import { exportContentBasis, type ExportEvidence, type ProcessingJob } from '../../packages/shared/src/index.js';
import { cleanFixtures, fixtureExportUrl, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);
let state: FixtureState;
let entries: ExportEvidence[];
test.beforeEach(async ({ page }) => {
  state = await installFixture(page);
  entries = ['srt', 'video'].map((format) => ({ version: 1, format, preparedAt: '2026-01-01T00:00:00Z', fingerprint: createHash('sha256').update(exportContentBasis(state.projects[0], format as any)).digest('hex') })) as ExportEvidence[];
  await page.route('**/api/caption-handoff/*/export-history', (route) => route.fulfill({ json: entries }));
});

test('silent-outro data and kit downloads match immediately and go stale on replacement or a caption edit', async ({ page }) => {
  const project = state.projects[0];
  project.transcript!.timing!.audioDurationMs = 1500;
  const { createCaptionHandoffService, defaultCaptionHandoffDependencies } = await import('../../apps/server/src/services/caption-handoff.js');
  const { readExportEvidence } = await import('../../apps/server/src/services/export-evidence.js');
  const service = createCaptionHandoffService({
    ...defaultCaptionHandoffDependencies(),
    getProject: async () => state.projects[0],
    withProjectWrite: async (_id, operation) => operation(state.projects[0], async () => { throw new Error('Unexpected project write'); }),
    mediaDuration: async () => 4000,
    geometry: async () => { throw new Error('Optional ASS unavailable in this fixture'); },
  });
  await page.route('**/api/caption-handoff/*/summary', async route => route.fulfill({ json: await service.summary(project.id) }));
  await page.route('**/api/caption-handoff/*/export', async route => {
    const file = await service.export(project.id, route.request().postDataJSON());
    await route.fulfill({ body: file.body, contentType: file.contentType, headers: { 'Content-Disposition': `attachment; filename="${file.filename}"` } });
  });
  await page.route('**/api/caption-handoff/*/export-history', async route => route.fulfill({ json: {
    timeline: await service.timeline(state.projects[0]), entries: await readExportEvidence(project.id),
  } }));

  const history = page.locator('.export-history');
  const openHistory = async () => {
    await openProject(page);
    await page.getByRole('button', { name: /^Export$/ }).click();
    await history.locator('summary').click();
  };
  await openHistory();
  await page.getByRole('button', { name: /Captions file/ }).click();
  await expect(page.getByRole('button', { name: 'Download SRT', exact: true })).toBeEnabled();
  await page.locator('.handoff-advanced summary').click();
  for (const [choice, action, format] of [
    [/^Studio caption data/, 'Download Studio data', 'DATA'],
    [/^Caption handoff kit/, 'Download handoff kit', 'BUNDLE'],
  ] as const) {
    await page.getByRole('button', { name: choice }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: action, exact: true }).click();
    await download;
    await expect(history.getByRole('listitem').filter({ has: page.getByText(format, { exact: true }) })).toContainText('Matches open project content.');
  }
  const original = { ...state.projects[0].media };
  state.projects[0].media = { ...original, filename: 'replacement.mp4', url: '/media/replacement.mp4' };
  await openHistory();
  await expect(history.getByText(/Changed since export/)).toHaveCount(2);
  state.projects[0].media = original;
  await openHistory();
  await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(2);
  await page.getByLabel('Caption 1 text', { exact: true }).fill('Edited closing credits');
  await expect(history.getByText(/Changed since export/)).toHaveCount(2);
});

test('receipts match, become stale on edits, survive reload, and differ by format', async ({ page }, info) => {
  await openProject(page);
  await page.getByRole('button', { name: /^Export$/ }).click();
  const history = page.locator('.export-history'); await history.locator('summary').click();
  await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(2);
  await page.getByLabel('Caption 1 text', { exact: true }).fill('New Khmer wording ខ្មែរ');
  await expect(history.getByText(/Changed since export/)).toHaveCount(2);
  await expect(history.locator('summary')).toContainText('2 need updating');
  await page.screenshot({ path: info.outputPath('freshness-desktop.png') });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.projects[0].captions[0].text).toBe('New Khmer wording ខ្មែរ');
  await page.reload(); await page.getByRole('button', { name: /Audit landscape/ }).click();
  await page.getByRole('button', { name: /^Export$/ }).click();
  await page.locator('.export-history summary').click();
  await expect(page.locator('.export-history').getByText(/Changed since export/)).toHaveCount(2);
});

test('unavailable history is unknown, retryable and does not block rendering', async ({ page }) => {
  await page.route('**/api/caption-handoff/*/export-history', (route) => route.fulfill({ status: 503, json: { error: 'Synthetic history unavailable' } }));
  await openProject(page); await page.getByRole('button', { name: /^Export$/ }).click();
  const history = page.locator('.export-history'); await history.locator('summary').click();
  await expect(history).toContainText('Freshness is unknown');
  await expect(page.getByRole('button', { name: 'Render captioned video', exact: true })).toBeEnabled();
  await page.route('**/api/caption-handoff/*/export-history', (route) => route.fulfill({ json: [] }));
  await history.getByRole('button', { name: 'Retry export history' }).click();
  await expect(history).toContainText('Earlier exports have unknown freshness');
});

test('caption-only freshness ignores an appearance edit while video freshness changes', async ({ page }, info) => {
  state.projects[0].captionAppearance!.textColor = '#FF0000';
  await page.setViewportSize({ width: 390, height: 844 });
  await openProject(page); await page.getByRole('button', { name: /^Export$/ }).click();
  const history = page.locator('.export-history'); await history.locator('summary').click();
  await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
  await expect(history.getByText(/Changed since export/)).toHaveCount(1);
  expect(await history.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await history.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('freshness-mobile.png') });
});

test('a delayed history response cannot publish into a different project', async ({ page }) => {
  let enter!: () => void; let release!: () => void; let finish!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  await page.route('**/api/caption-handoff/*/export-history', async (route) => {
    if (route.request().url().includes('/landscape/')) {
      enter(); await gate;
      await route.fulfill({ json: entries }).catch(() => {});
      finish();
    } else await route.fulfill({ json: [] });
  });
  try {
    await openProject(page); await page.getByRole('button', { name: /^Export$/ }).click(); await entered;
    await page.getByRole('button', { name: 'Back to Home', exact: true }).click();
    await page.getByRole('button', { name: /Audit second/ }).click();
    await page.getByRole('button', { name: /^Export$/ }).click();
    const history = page.locator('.export-history'); await history.locator('summary').click();
    await expect(history).toContainText('No recorded exports');
    release(); await finished;
    await expect(history.locator('li')).toHaveCount(0);
    await expect(page.locator('.project-title strong')).toHaveText('Audit second');
  } finally { release(); }
});

test('Activity identifies exact old render content and keeps legacy video downloads available', async ({ page }) => {
  const resultExport = { filename: 'synthetic-captioned.mp4', url: fixtureExportUrl(), sizeBytes: 12000, width: 640, height: 360,
    frameRate: 25, videoCodec: 'h264' as const, encoder: 'libx264', audioCodec: null, durationMs: 4000, createdAt: '2026-01-01T00:00:02Z' };
  const base: ProcessingJob = { id: 'receipt', type: 'export-video', projectId: 'landscape', projectTitle: 'Audit landscape', status: 'completed',
    stage: 'complete', progress: 100, message: 'Ready', canResume: false, createdAt: resultExport.createdAt, updatedAt: resultExport.createdAt, resultExport };
  state.jobs = [{ ...base, exportContentFingerprint: entries.find((entry) => entry.format === 'video')!.fingerprint }, { ...base, id: 'legacy' }];
  state.projects[0].captions[0].text = 'New content after render';
  await openProject(page); await page.getByLabel('Open project tools', { exact: true }).click();
  await page.getByRole('menuitem', { name: /Processing jobs/ }).click();
  const activity = page.getByRole('dialog', { name: 'Activity', exact: true });
  await expect(activity).toContainText('This video contains earlier content');
  await expect(activity).toContainText('This earlier export has no receipt');
  await expect(activity.getByRole('button', { name: 'Download video', exact: true })).toHaveCount(2);
});

async function editAppearanceSize(page: Page, size: number) {
  if (await page.getByRole('button', { name: 'Edit appearance', exact: true }).isVisible()) {
    await page.getByRole('button', { name: 'Edit appearance', exact: true }).click();
  } else await page.locator('.stage-rail').getByRole('button', { name: 'Appearance', exact: true }).click();
  await expect(page.getByLabel('Khmer font', { exact: true })).toBeEnabled();
  await page.getByLabel(/^Size /).fill(String(size));
}

async function openActivity(page: Page) {
  await page.getByLabel('Open project tools', { exact: true }).click();
  await page.getByRole('menuitem', { name: /Processing jobs/ }).click();
  return page.getByRole('dialog', { name: 'Activity', exact: true });
}

function completedVideo(fingerprint: string, id = 'appearance-receipt'): ProcessingJob {
  const createdAt = '2026-01-01T00:00:02Z';
  return { id, type: 'export-video', projectId: 'landscape', projectTitle: 'Audit landscape', status: 'completed',
    stage: 'complete', progress: 100, message: 'Ready', canResume: false, createdAt, updatedAt: createdAt,
    exportContentFingerprint: fingerprint,
    resultExport: { filename: 'synthetic-captioned.mp4', url: fixtureExportUrl(), sizeBytes: 12000, width: 640, height: 360,
      frameRate: 25, videoCodec: 'h264', encoder: 'libx264', audioCodec: null, durationMs: 4000, createdAt } };
}

async function installCompletedRenders(page: Page) {
  await page.route('**/api/video-export/*/jobs', async (route) => {
    const body = route.request().postDataJSON();
    // Synthetic completion retains the admission's actual UI-selected snapshot.
    // This checks comparison wiring, not native rendering or receipt persistence.
    const snapshot = structuredClone({ ...state.projects[0], captionAppearance: body.appearance });
    const fingerprint = createHash('sha256').update(exportContentBasis(snapshot, 'video')).digest('hex');
    const job = { ...completedVideo(fingerprint, `appearance-render-${state.jobs.length}`), status: 'queued', stage: 'queued', progress: 0, message: 'Queued' } as ProcessingJob;
    state.jobs = [job, ...state.jobs];
    await route.fulfill({ status: 202, json: { ...job, lastUsedSettingsSaved: true } });
  });
}

async function renderVideo(page: Page) {
  const count = state.jobs.length;
  await page.getByRole('button', { name: 'Render captioned video', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Render anyway', exact: true }).click();
  await expect.poll(() => state.jobs.length).toBe(count + 1);
  await expect(page.getByRole('button', { name: 'Export already running', exact: true })).toBeVisible();
  const job = state.jobs[0];
  state.jobs[0] = { ...job, status: 'completed', stage: 'complete', progress: 100, message: 'Ready' };
  entries = [...entries.filter((entry) => entry.format !== 'video'), { version: 1, format: 'video', fingerprint: job.exportContentFingerprint!, preparedAt: job.createdAt }];
  await expect(page.getByRole('button', { name: 'Render captioned video', exact: true })).toBeEnabled();
}

for (const completion of ['at footer', 'in Activity'] as const) test('phone Export tracks the running job through completion ' + completion, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const job: ProcessingJob = { id: 'render-at-footer', type: 'export-video', projectId: state.projects[0].id,
    projectTitle: state.projects[0].title, status: 'running', stage: 'video-export', progress: 43,
    message: 'Encoding video.', canResume: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  state.jobs = [job];
  await openProject(page);
  await page.locator('[data-stage=export]').click();
  const footer = page.locator('.export-finalize');
  const activity = footer.getByRole('button', { name: 'Activity', exact: true });
  await expect(activity).toContainText('43%');
  await expect(activity).toHaveAccessibleDescription(/43%/);
  await expect(footer.getByRole('button', { name: 'Export already running' })).toBeDisabled();
  await activity.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Activity' });
  await expect(dialog.getByRole('article')).toBeFocused();
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '43');
  await page.keyboard.press('Escape');
  await expect(activity).toBeFocused();
  if (completion === 'in Activity') await activity.click();
  state.jobs[0] = { ...job, status: 'completed', stage: 'complete', progress: 100 };
  await page.evaluate(() => window.dispatchEvent(new Event('sthang:jobs-updated')));
  if (completion === 'in Activity') {
    await expect(dialog.locator('.job-completed')).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await expect(footer).toBeFocused();
  await expect(footer.getByRole('button', { name: 'Render captioned video' })).toBeEnabled();
});

test('actual appearance A to B to A compares both Export and Activity against the saved look', async ({ page }) => {
  await installCompletedRenders(page);
  const originalSize = state.projects[0].captionAppearance!.fontSize1080;
  await openProject(page);
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  await renderVideo(page); // A
  await editAppearanceSize(page, 90); // B, through the real Appearance control
  await expect.poll(() => state.projects[0].captionAppearance!.fontSize1080).toBe(90);
  const activity = await openActivity(page); // Direct entry: do not visit Export first.
  await expect(activity.getByText(/This video contains earlier content/)).toHaveCount(1);
  await activity.getByRole('button', { name: 'Close Activity' }).click();
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  const history = page.locator('.export-history');
  await history.locator('summary').click();
  await expect(history.getByText(/Changed since export/)).toHaveCount(1);
  await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
  await renderVideo(page); // B
  await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(2);
  await openActivity(page);
  await expect(activity.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
  await expect(activity.getByText(/This video contains earlier content/)).toHaveCount(1);
  await activity.getByRole('button', { name: 'Close Activity' }).click();
  await editAppearanceSize(page, originalSize); // A again
  await expect.poll(() => state.projects[0].captionAppearance!.fontSize1080).toBe(originalSize);
  await openActivity(page);
  await expect(activity.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
  await expect(activity.getByText(/This video contains earlier content/)).toHaveCount(1);
  // The original A receipt matches again; B is the stale job.
  await expect(activity.locator('.job-list article').nth(0)).toContainText('This video contains earlier content');
  await expect(activity.locator('.job-list article').nth(1)).toContainText('Matches open project content.');
  await activity.getByRole('button', { name: 'Close Activity' }).click();
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  await page.locator('.export-history summary').click();
  await expect(page.locator('.export-history').getByText(/Changed since export/)).toHaveCount(1);
});

test('actual appearance edit remains unknown during its save and after failure in Export and direct Activity', async ({ page }) => {
  state.jobs = [completedVideo(entries.find((entry) => entry.format === 'video')!.fingerprint)];
  let started!: () => void; let release!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/video-export/*/appearance', async (route) => {
    started(); await gate;
    await route.fulfill({ status: 500, json: { error: 'Synthetic appearance save failure' } });
  });
  try {
    await openProject(page); await editAppearanceSize(page, 90);
    const activity = await openActivity(page);
    await entered;
    await expect(activity.getByText('Matches open project content.', { exact: true })).toHaveCount(0);
    await expect(activity).toContainText(/Checking export content|Freshness unknown/);
    release();
    await expect(activity).toContainText('Freshness unknown');
    await expect(activity.getByText(/Changed since export/)).toHaveCount(0);
    await activity.getByRole('button', { name: 'Close Activity' }).click();
    await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
    const history = page.locator('.export-history'); await history.locator('summary').click();
    await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
    await expect(history.getByText(/Freshness unknown/)).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Render captioned video', exact: true })).toBeDisabled();
  } finally { release(); }
});

test('appearance reconciliation preserves unsaved caption edits and plain-format comparisons', async ({ page }) => {
  state.profile.preferences.autosaveDelayMs = 60_000;
  const savedText = state.projects[0].captions[0].text;
  await openProject(page); await editAppearanceSize(page, 90);
  await expect.poll(() => state.projects[0].captionAppearance!.fontSize1080).toBe(90);
  let entered!: () => void; let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/projects/landscape/appearance', async (route) => {
    const snapshot = structuredClone(state.projects[0]);
    entered(); await gate; await route.fulfill({ json: snapshot });
  });
  try {
    await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click(); await started;
    const history = page.locator('.export-history'); await history.locator('summary').click();
    const input = page.getByLabel('Caption 1 text', { exact: true });
    await input.fill('Unfinished caption ខ្មែរ');
    release();
    await expect(history.getByText(/Changed since export/)).toHaveCount(2);
    await expect(input).toHaveValue('Unfinished caption ខ្មែរ');
    expect(state.projects[0].captions[0].text).toBe(savedText);
  } finally { release(); }
});

test('failed appearance reads stay unknown and retry compares the actual edited look', async ({ page }) => {
  await openProject(page); await editAppearanceSize(page, 90);
  await expect.poll(() => state.projects[0].captionAppearance!.fontSize1080).toBe(90);
  let fail = true;
  await page.route('**/api/projects/landscape/appearance', (route) => route.fulfill(fail
    ? { status: 503, json: { error: 'Synthetic saved appearance unavailable' } }
    : { json: state.projects[0] }));
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  const history = page.locator('.export-history'); await history.locator('summary').click();
  await expect(history.getByText(/Freshness unknown/)).toHaveCount(1);
  await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
  fail = false;
  await page.getByRole('button', { name: 'Retry appearance load', exact: true }).click();
  await expect(history.getByText(/Changed since export/)).toHaveCount(1);
  await expect(history.getByText(/Freshness unknown/)).toHaveCount(0);
});

test('a delayed appearance response cannot supply a different project or media comparison', async ({ page }) => {
  await openProject(page); await editAppearanceSize(page, 90);
  await expect.poll(() => state.projects[0].captionAppearance!.fontSize1080).toBe(90);
  let entered!: () => void; let release!: () => void; let finished!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const complete = new Promise<void>((resolve) => { finished = resolve; });
  await page.route('**/api/projects/landscape/appearance', async (route) => {
    const snapshot = structuredClone(state.projects[0]);
    entered(); await gate;
    await route.fulfill({ json: snapshot }).catch(() => {}); finished();
  });
  try {
    await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click(); await started;
    await page.locator('.export-history summary').click();
    await expect(page.locator('.export-history').getByText(/Freshness unknown/)).toHaveCount(1);
    await page.getByRole('button', { name: 'Back to Home', exact: true }).click();
    await page.getByRole('button', { name: /Audit second/ }).click();
    const secondReceipt = { version: 1, format: 'video', preparedAt: '2026-01-01T00:00:00Z',
      fingerprint: createHash('sha256').update(exportContentBasis(state.projects[1], 'video')).digest('hex') } as const;
    entries = [secondReceipt];
    await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
    const history = page.locator('.export-history'); await history.locator('summary').click();
    await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
    release(); await complete;
    await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
    await expect(page.locator('.project-title strong')).toHaveText('Audit second');
  } finally { release(); }
});

test('a same-project response for replaced media leaves styled freshness unknown', async ({ page }) => {
  await openProject(page); await editAppearanceSize(page, 90);
  await expect.poll(() => state.projects[0].captionAppearance!.fontSize1080).toBe(90);
  const replacement = structuredClone(state.projects[0]);
  replacement.media = { ...replacement.media, filename: 'replacement.mp4', size: replacement.media.size + 1 };
  await page.route('**/api/projects/landscape/appearance', (route) => route.fulfill({ json: replacement }));
  await page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true }).click();
  const history = page.locator('.export-history'); await history.locator('summary').click();
  await expect(history.getByText(/Freshness unknown/)).toHaveCount(1);
  await expect(history.getByText('Matches open project content.', { exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Render captioned video', exact: true })).toBeDisabled();
});

test('SRT exposes style, source timing and overlap before download; progress follows the active output', async ({ page }) => {
  const project = state.projects[0];
  project.captions[0].endMs = project.captions[1].startMs + 100;
  state.jobs = [{ id: 'output-ownership', type: 'export-video', projectId: project.id, projectTitle: project.title,
    status: 'running', stage: 'video-export', progress: 43, message: 'Encoding video.', canResume: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }];
  await openProject(page);
  await page.locator('[data-stage=export]').click();
  const progress = page.locator('.export-finalize [role=progressbar]');
  await expect(progress).toHaveAttribute('aria-valuenow', '43');
  await expect(page.locator('.job-toast')).toHaveCount(0);
  await page.getByRole('button', { name: /Captions file/ }).click();
  await expect(page.locator('.job-toast')).toContainText('43%');
  await expect(progress).toHaveCount(0);
  const download = page.getByRole('button', { name: 'Download SRT', exact: true });
  await expect(download).toHaveAccessibleDescription(/Text and timing.*0:00.*overlap/i);
  const transfer = page.getByRole('group', { name: 'What transfers with SRT', exact: true });
  await expect(transfer.getByRole('heading', { name: 'What transfers with SRT', exact: true })).toBeVisible();
  await expect(transfer).toContainText('Caption text and source-media cue timing.');
  await expect(transfer).toContainText('Set again in editor');
  for (const id of ['srt-styling-note', 'srt-time-note', 'srt-overlap-note']) {
    const note = page.locator('#' + id);
    await expect(note).toBeVisible();
    expect((await note.boundingBox())!.y).toBeLessThan((await download.boundingBox())!.y);
  }
  await page.getByRole('button', { name: /Captioned video MP4/ }).click();
  await expect(progress).toHaveAttribute('aria-valuenow', '43');
  await expect(page.locator('.job-toast')).toHaveCount(0);
  await page.locator('[data-stage=appearance]').click();
  await expect(page.locator('.job-toast')).toContainText('43%');
});
