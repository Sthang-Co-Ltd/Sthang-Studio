import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test as base, expect, type Page } from '@playwright/test';
import { hydrateCaptionWordTimings, type CaptionProject, type CaptionSegment, type ProcessingJob, type ProjectHistoryEntry, type RegenerationProposal } from '@kcs/shared';
import { cleanFixtures, expandAppearanceSection, fixtureMedia, installFixture, openProject, prepareFixtures, seek, type FixtureState } from './fixtures.mjs';
import { closeOwnedBrowserContext, installBrowserNetworkGuard } from './owned-browser-routes.mjs';
import { prepareOwnedStateRoot, requireHarnessConfig, verifyOwnedStateRoot } from './harness-config.mjs';
import { cleanupOwnedApiClients, startOwnedApi, stopOwnedApi } from './owned-api-harness.mjs';
import { deferredHighlight, stubHighlightRoutes } from './word-highlight-routes.mjs';

const test = base.extend({ context: async ({ context }, use) => {
  try { await use(context); } finally { await closeOwnedBrowserContext(context); }
} });

let state: FixtureState;
const project = () => state.projects[0];
const writes = () => state.requests.filter(({ path, method }) => path.endsWith('/captions') && method === 'PUT');
const savedIds = () => project().captions.map(({ id }) => id);
const row = (page: Page, id: string) => page.locator(`[data-caption-id="${id}"]`);
const selected = (page: Page) => page.locator('.caption-row.selected-range');
const rows = (page: Page) => page.locator('.caption-list .caption-row');
const toast = (page: Page) => page.locator('.toast-slot[data-motion-state="open"] .structure-undo-toast');
const notice = (page: Page) => page.locator('[data-toast-timer="notice"]');
const undo = (page: Page) => toast(page).locator('.toast-action');
const add = (page: Page) => page.getByRole('button', { name: 'Add caption', exact: true });
const save = (page: Page) => page.locator('.save-action');
const failure = (page: Page) => page.locator('.save-failure');
const tools = (page: Page) => page.getByLabel('Open project tools', { exact: true });
const media = (page: Page) => page.locator('video').evaluate((video: HTMLVideoElement) => ({ time: video.currentTime, paused: video.paused }));

async function edit(page: Page, id: string, name: string) {
  await row(page, id).locator('.row-more').click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

async function dismiss(page: Page) {
  await toast(page).getByRole('button', { name: 'Dismiss caption edit notice' }).click();
}

async function openActivity(page: Page) {
  await tools(page).click();
  await page.getByRole('menuitem', { name: /Processing jobs/ }).click();
  return page.getByRole('dialog', { name: 'Activity', exact: true });
}

function job(id: string, status: 'completed' | 'failed', type: ProcessingJob['type'], extra: Partial<ProcessingJob> = {}): ProcessingJob {
  return { id, type, projectId: project().id, projectTitle: project().title, status,
    stage: status, progress: status === 'completed' ? 100 : 25, message: status,
    canResume: status === 'failed', createdAt: project().createdAt, updatedAt: project().updatedAt, ...extra };
}

test.describe('Caption structure Undo with fixture routes', () => {
  test.beforeAll(prepareFixtures);
  test.afterAll(cleanFixtures);
  test.beforeEach(async ({ page }) => {
    state = await installFixture(page);
    state.projects[0].captions = hydrateCaptionWordTimings(state.projects[0]).captions;
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
  });

  const cases = [
    { menu: 'Delete caption', message: 'Caption 1 deleted.', action: 'Undo caption deletion', restored: 'Caption restored.', count: 2 },
    { menu: 'Split caption', message: 'Caption 1 split into 2 captions.', action: 'Undo caption split', restored: 'Split undone.', count: 4 },
    { menu: 'Merge with next', message: 'Merged captions 1 and 2.', action: 'Undo caption merge', restored: 'Merge undone.', count: 2 },
  ] as const;

  for (const scenario of cases) for (const activation of ['toast', 'keyboard'] as const) {
    test(`${scenario.menu} can be undone through the ${activation} before any structural save`, async ({ page }, info) => {
      const before = structuredClone(project().captions);
      await openProject(page);
      await edit(page, 'c1', scenario.menu);
      await expect(rows(page)).toHaveCount(scenario.count);
      await expect(toast(page)).toContainText(scenario.message);
      await expect(undo(page)).toHaveAccessibleName(scenario.action);
      await expect(undo(page)).not.toBeFocused();
      await page.clock.runFor(1200);
      expect(writes()).toHaveLength(0);

      if (activation === 'toast') {
        if (scenario.menu === 'Delete caption') await page.screenshot({ path: info.outputPath('caption-structure-undo-1440x1000.png') });
        await undo(page).focus();
        await page.keyboard.press('Enter');
        await expect(row(page, 'c1').locator('.row-more')).toBeFocused();
      } else {
        const focusedTrigger = selected(page).locator('.row-more');
        const focusedId = await selected(page).getAttribute('data-caption-id');
        expect(focusedId).not.toBeNull();
        await focusedTrigger.focus();
        await page.keyboard.press('Control+z');
        // Delete keeps its replacement row; split and merge remove the
        // focused replacement and return focus to the restored original.
        await expect(row(page, scenario.menu === 'Delete caption' ? focusedId! : 'c1').locator('.row-more')).toBeFocused();
      }
      await expect(notice(page)).toHaveText(scenario.restored);
      await expect(toast(page)).toHaveCount(0);
      await expect(rows(page)).toHaveCount(3);
      await page.clock.runFor(1000);
      await expect.poll(() => writes().length).toBe(1);
      expect(writes()[0].body.captions).toEqual(before);
      await expect(save(page)).toBeDisabled();
      await openProject(page);
      await expect(rows(page)).toHaveCount(3);
      expect(project().captions).toEqual(before);
    });
  }

  for (const end of ['timeout', 'dismiss'] as const) {
    test(`autosave resumes after ${end} and the deletion persists on reload`, async ({ page }) => {
      await openProject(page);
      await edit(page, 'c1', 'Delete caption');
      await page.mouse.move(1, 1);
      await page.clock.runFor(1200);
      await expect(undo(page)).toBeVisible();
      expect(writes()).toHaveLength(0);
      if (end === 'dismiss') await dismiss(page);
      else await page.clock.runFor(5600);
      await expect(toast(page)).toHaveCount(0);
      await page.clock.runFor(800);
      await expect.poll(savedIds).toEqual(['c2', 'c3']);
      await expect(save(page)).toBeDisabled();
      await openProject(page);
      await expect(row(page, 'c1')).toHaveCount(0);
    });
  }

  test('autosave resumes after cancelling a media reset confirmation past the Undo deadline', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c1', 'Delete caption');
    await expect(undo(page)).toBeVisible();
    await page.clock.runFor(4000);
    await tools(page).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /^Replace media/ }).click();
    await (await chooser).setFiles({ name: 'replacement.mp4', mimeType: 'video/mp4', buffer: fixtureMedia() });
    const replace = page.getByRole('dialog', { name: 'Replace media', exact: true });
    await replace.getByRole('radio', { name: /^Start over/ }).check();
    await replace.getByRole('button', { name: 'Continue', exact: true }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Start over with this media?', exact: true });
    await expect(confirm).toBeVisible();
    await page.clock.runFor(6500);
    await expect(undo(page)).toHaveCount(0);
    expect(writes()).toHaveLength(0);

    await confirm.getByRole('button', { name: 'Keep current project', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await page.clock.runFor(500);
    await expect.poll(savedIds).toEqual(['c2', 'c3']);
    expect(writes()).toHaveLength(1);
    expect(writes()[0].body.source).toBe('autosave');
  });

  test('the original deadline survives a toast gap and retires only the focused action', async ({ page }) => {
    state.profile.preferences.autosaveDelayMs = 5000;
    await openProject(page);
    await edit(page, 'c1', 'Delete caption');
    await page.mouse.move(1, 1);
    await page.clock.runFor(7050);
    await expect(toast(page)).toHaveCount(0);
    expect(writes()).toHaveLength(0);
    await edit(page, 'c2', 'Delete caption');
    await undo(page).focus();
    await expect(undo(page)).toBeFocused();
    await page.clock.runFor(3100);
    await expect(undo(page)).toHaveCount(0);
    await expect(toast(page)).toContainText('Caption 1 deleted.');
    await expect(add(page)).toBeFocused();
    await expect.poll(savedIds).toEqual(['c3']);
    expect(writes()).toHaveLength(1);
    await page.keyboard.press('Control+z');
    await expect(rows(page)).toHaveCount(1);
  });

  for (const method of ['button', 'shortcut'] as const) {
    test(`manual Save via ${method} retires the offer and persists the chosen structure`, async ({ page }) => {
      await openProject(page);
      await edit(page, 'c1', 'Delete caption');
      await expect(undo(page)).toBeVisible();
      expect(writes()).toHaveLength(0);
      if (method === 'button') await save(page).click();
      else await page.keyboard.press('Control+s');
      await expect(toast(page)).toHaveCount(0);
      await expect.poll(savedIds).toEqual(['c2', 'c3']);
      expect(writes()[0].body.source).toBe('manual-save');
    });
  }

  test('the inverse keeps a newer selection, including when Undo owned keyboard focus', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c1', 'Delete caption');
    await row(page, 'c3').locator('.row-more').focus();
    await undo(page).focus();
    await page.keyboard.press('Enter');
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'c3');
    await expect(row(page, 'c3').locator('.row-more')).toBeFocused();
    await expect(row(page, 'c1')).toBeVisible();
  });

  test('Dismiss returns keyboard focus to the row it came from', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c3', 'Delete caption');
    await row(page, 'c2').locator('.row-more').focus();
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'c2');
    const dismissButton = toast(page).getByRole('button', { name: 'Dismiss caption edit notice' });
    await dismissButton.focus();
    await page.keyboard.press('Enter');
    await expect(toast(page)).toHaveCount(0);
    await expect(row(page, 'c2').locator('.row-more')).toBeFocused();
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'c2');
    await expect(row(page, 'c3')).toHaveCount(0);
  });

  test('Ctrl+Z from Dismiss restores selection and focus to the deleted caption', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c3', 'Delete caption');
    await row(page, 'c2').locator('.row-more').focus();
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'c2');
    const dismissButton = toast(page).getByRole('button', { name: 'Dismiss caption edit notice' });
    await dismissButton.focus();
    await expect(dismissButton).toBeFocused();

    await page.keyboard.press('Control+z');
    await expect(toast(page)).toHaveCount(0);
    await expect(row(page, 'c3')).toBeVisible();
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'c3');
    await expect(row(page, 'c3').locator('.row-more')).toBeFocused();
  });

  test('Delete and Undo restore selection and focus outside the initial virtualized window', async ({ page }) => {
    project().captions = Array.from({ length: 60 }, (_, index) => ({
      id: 'virtual-' + (index + 1), text: 'Caption ' + (index + 1), startMs: index * 65, endMs: (index + 1) * 65,
    }));
    await openProject(page);
    const target = row(page, 'virtual-60');
    await expect(rows(page).first()).toBeVisible();
    await expect(target).toHaveCount(0);
    await page.locator('.caption-list').evaluate((list) => { list.scrollTop = list.scrollHeight; });
    await expect(target).toBeInViewport();
    await edit(page, 'virtual-60', 'Delete caption');
    await expect(target).toHaveCount(0);
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'virtual-59');

    await undo(page).focus();
    await page.keyboard.press('Enter');
    await expect(target).toBeInViewport();
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'virtual-60');
    await expect(target.locator('.row-more')).toBeFocused();
  });

  test('a stale Undo leaves rows, playback and selection as they were at invocation', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c1', 'Split caption');
    await rows(page).first().locator('.row-approve').click();
    await row(page, 'c3').locator('.row-more').focus();
    await seek(page, 1100);
    await undo(page).focus();
    const clock = await media(page);
    const ids = await rows(page).evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-caption-id')));
    await page.keyboard.press('Enter');
    await expect(notice(page)).toHaveText("Those captions changed, so this edit can't be undone. Your newer edits were kept. Check History for an earlier version.");
    await expect(toast(page)).toHaveCount(0);
    await expect(add(page)).toBeFocused();
    await expect(selected(page)).toHaveAttribute('data-caption-id', 'c3');
    expect(await media(page)).toEqual(clock);
    expect(await rows(page).evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-caption-id')))).toEqual(ids);
    expect(writes()).toHaveLength(0);
  });

  test('a queued caption save retires a newer offer before sending its payload', async ({ page }) => {
    const preflight = deferredHighlight();
    const acknowledgement = deferredHighlight();
    let checking = false;
    let sent: CaptionSegment[] | undefined;
    await openProject(page);
    await page.route('**/api/projects/landscape', async (route) => {
      checking = true;
      await preflight.promise;
      await route.fallback();
    });
    await page.route('**/api/projects/landscape/captions', async (route) => {
      if (sent) return route.fallback();
      sent = route.request().postDataJSON().captions;
      await acknowledgement.promise;
      await route.fallback();
    });
    try {
      await row(page, 'c3').locator('.row-approve').click();
      await page.clock.runFor(600);
      await expect.poll(() => checking).toBe(true);
      await edit(page, 'c1', 'Delete caption');
      await expect(undo(page)).toBeVisible();
      expect(sent).toBeUndefined();
      preflight.release();
      await expect.poll(() => sent?.map(({ id }) => id)).toEqual(['c1', 'c2', 'c3']);
      await expect(toast(page)).toHaveCount(0);
      await expect(row(page, 'c1')).toHaveCount(0);
    } finally {
      preflight.release();
      acknowledgement.release();
    }
  });

  for (const status of [200, 409] as const) {
    test(`an older caption save acknowledgement (${status}) cannot replace the watched draft`, async ({ page }) => {
      const hold = deferredHighlight();
      let admitted = false;
      await page.route('**/api/projects/landscape/captions', async (route) => {
        if (admitted) return route.fallback();
        admitted = true;
        await hold.promise;
        if (status === 409) await route.fulfill({ status, json: { error: 'Captions changed elsewhere', code: 'CAPTION_REVISION_CHANGED' } });
        else await route.fallback();
      });
      try {
        await openProject(page);
        await row(page, 'c3').locator('.row-approve').click();
        await page.clock.runFor(600);
        await expect.poll(() => admitted).toBe(true);
        await edit(page, 'c1', 'Delete caption');
        await expect(undo(page)).toBeVisible();
        hold.release();
        if (status === 409) {
          await expect(failure(page)).toBeVisible();
          await expect(toast(page)).toHaveCount(0);
          await row(page, 'c2').locator('.row-more').focus();
          await page.keyboard.press('Control+z');
          await expect(rows(page)).toHaveCount(2);
        } else {
          await expect.poll(() => writes().length).toBe(1);
          await expect(save(page)).not.toHaveAttribute('aria-busy', 'true');
          await expect(rows(page)).toHaveCount(2);
          await undo(page).click();
          await expect(row(page, 'c1')).toBeVisible();
          await expect(row(page, 'c3').locator('.row-approve')).toHaveAttribute('aria-pressed', 'true');
        }
      } finally { hold.release(); }
    });
  }

  for (const retryWithOffer of [false, true]) {
    test(`a failed save preserves local Undo and waits for Retry save${retryWithOffer ? ' with a live offer' : ''}`, async ({ page }) => {
      let fail = true;
      let attempts = 0;
      await page.route('**/api/projects/landscape/captions', (route) => {
        attempts++;
        return fail ? route.fulfill({ status: 500, json: { error: 'Synthetic caption save failure' } }) : route.fallback();
      });
      await openProject(page);
      await row(page, 'c3').locator('.row-approve').click();
      await page.clock.runFor(700);
      await expect(failure(page)).toBeVisible();
      await edit(page, 'c1', 'Delete caption');
      await undo(page).click();
      await expect(row(page, 'c1')).toBeVisible();
      // A later edit can still offer local Undo after the original hold would expire.
      await page.clock.runFor(10_500);
      await expect(failure(page)).toBeVisible();
      expect(attempts).toBe(1);
      if (retryWithOffer) {
        await edit(page, 'c2', 'Delete caption');
        await expect(undo(page)).toBeVisible();
      }
      fail = false;
      await failure(page).getByRole('button', { name: 'Retry save', exact: true }).click();
      await expect(toast(page)).toHaveCount(0);
      await expect(failure(page)).toHaveCount(0);
      await expect(save(page)).toBeDisabled();
      expect(attempts).toBe(2);
      await openProject(page);
      await expect(row(page, 'c1')).toBeVisible();
      await expect(row(page, 'c2')).toHaveCount(retryWithOffer ? 0 : 1);
      await expect(row(page, 'c3').locator('.row-approve')).toHaveAttribute('aria-pressed', 'true');
    });
  }

  test('leaving the project clears its offer before opening a different project', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c1', 'Delete caption');
    await expect(undo(page)).toBeVisible();
    await page.getByRole('button', { name: 'Back to Home', exact: true }).click();
    await page.getByRole('button', { name: /Audit second/ }).click();
    await expect(toast(page)).toHaveCount(0);
    await row(page, 'c1').locator('.row-more').focus();
    await page.keyboard.press('Control+z');
    await expect(rows(page)).toHaveCount(3);
    expect(savedIds()).toEqual(['c2', 'c3']);
  });

  test('History restore retires the outstanding offer before restoring its checkpoint', async ({ page }) => {
    const checkpoint: ProjectHistoryEntry = { id: 'saved-three', projectId: project().id, createdAt: project().createdAt,
      label: 'Before manual save', source: 'manual-save', captionCount: 3, approvedCount: 0, textLockedCount: 0, timingLockedCount: 0 };
    const earlier = structuredClone(project().captions);
    await page.route('**/api/projects/landscape/history', (route) => route.fulfill({ json: [checkpoint] }));
    const restore = deferredHighlight();
    let pending = false;
    await page.route(`**/api/projects/landscape/history/${checkpoint.id}/restore`, async (route) => {
      pending = true;
      await restore.promise;
      project().captions = earlier;
      await route.fulfill({ json: project() });
    });
    try {
      await openProject(page);
      await edit(page, 'c1', 'Delete caption');
      await expect(undo(page)).toBeVisible();
      await tools(page).click();
      const history = page.getByRole('dialog', { name: 'Project history', exact: true });
      await page.getByRole('menuitem', { name: /Restore an earlier checkpoint/ }).click();
      await history.getByRole('button', { name: /^Restore / }).click();
      await expect(undo(page)).toBeVisible();
      await page.getByRole('button', { name: 'Restore checkpoint', exact: true }).click();
      await expect.poll(() => pending).toBe(true);
      await expect(toast(page)).toHaveCount(0);
      await expect(row(page, 'c1')).toHaveCount(0);
      restore.release();
      await expect(row(page, 'c1')).toBeVisible();
    } finally { restore.release(); }
  });

  test('proposal acceptance retires the offer before the caption mutation', async ({ page }) => {
    const proposal: RegenerationProposal = {
      id: 'restore-proposal', projectId: project().id, projectTitle: project().title, createdAt: project().createdAt,
      expiresAt: '2099-01-01T00:00:00.000Z', startMs: 200, endMs: 1000, lockedCaptionsPreserved: 0,
      unchangedCount: 0, changes: [], currentCaptions: [project().captions[0]],
      proposedCaptions: [{ ...project().captions[0], text: 'Proposed new wording', wordTiming: undefined }], passNumber: 1, strategy: 'standard',
    };
    state.jobs = [job('completed-proposal', 'completed', 'regenerate-range', { proposalId: proposal.id })];
    await page.route(`**/api/projects/landscape/regeneration-proposals/${proposal.id}`, (route) => route.fulfill({ json: proposal }));
    const gate = deferredHighlight();
    let accepted = false;
    await page.route(`**/api/projects/landscape/regeneration-proposals/${proposal.id}/apply`, async (route) => {
      accepted = true;
      expect(route.request().postDataJSON().mode).toBe('all');
      await gate.promise;
      project().captions[0] = proposal.proposedCaptions[0];
      await route.fulfill({ json: project() });
    });
    try {
      await openProject(page);
      await (await openActivity(page)).getByRole('button', { name: 'Open result', exact: true }).click();
      const comparison = page.getByRole('region', { name: 'Caption comparison', exact: true });
      await edit(page, 'c2', 'Delete caption');
      await expect(undo(page)).toBeVisible();
      await row(page, 'c3').locator('.row-more').focus();
      await page.keyboard.press('Control+z');
      await expect(row(page, 'c2')).toHaveCount(0);
      await comparison.getByRole('button', { name: 'Use proposed', exact: true }).click();
      await expect.poll(() => accepted).toBe(true);
      await expect(toast(page)).toHaveCount(0);
      gate.release();
      await expect(comparison).toHaveCount(0);
    } finally { gate.release(); }
  });

  test('resuming a caption job for the open project retires the offer before sending Resume', async ({ page }) => {
    state.jobs = [job('interrupted-caption', 'failed', 'transcribe')];
    const gate = deferredHighlight();
    let admitted = false;
    await page.route('**/api/jobs/interrupted-caption/resume', async (route) => {
      admitted = true;
      await gate.promise;
      await route.fallback();
    });
    try {
      await openProject(page);
      await edit(page, 'c1', 'Delete caption');
      await expect(undo(page)).toBeVisible();
      await (await openActivity(page)).getByRole('button', { name: 'Resume', exact: true }).click();
      await expect.poll(() => admitted).toBe(true);
      await expect(toast(page)).toHaveCount(0);
      expect(writes()).toHaveLength(0);
      gate.release();
      await expect(page.getByRole('dialog', { name: 'Activity' })).toContainText('Queued to resume');
    } finally { gate.release(); }
  });

  test('a held word-highlight acknowledgement conflicts if its target was deleted', async ({ page }) => {
    const target = project();
    target.transcript = null;
    target.captions = target.captions.map((caption, index): CaptionSegment => ({
      ...caption, text: `Caption ${index + 1}`, wordTiming: undefined, timingLocked: index !== 0,
    }));
    target.captionAppearance = { ...target.captionAppearance!, highlightMode: 'word' };
    const routes = await stubHighlightRoutes(page, target);
    const hold = routes.holdPublish = deferredHighlight();
    try {
      await openProject(page);
      await page.locator('.stage-rail').getByRole('button', { name: 'Appearance', exact: true }).click();
      await expandAppearanceSection(page, 'words');
      const highlight = page.getByRole('region', { name: 'Word highlight results' });
      await highlight.getByRole('button', { name: 'Apply to all captions', exact: true }).click();
      await expect.poll(() => routes.committed.length).toBe(1);
      expect(routes.committed[0].map(({ id }) => id)).toEqual(['c1']);
      await edit(page, 'c1', 'Delete caption');
      await expect(undo(page)).toBeVisible();
      await expect(undo(page)).toHaveAttribute('aria-disabled', 'true');
      hold.release();
      await expect(failure(page)).toBeVisible();
      await expect(save(page)).toBeDisabled();
      await expect(toast(page)).toHaveCount(0);
      await row(page, 'c2').locator('.row-more').focus();
      await page.keyboard.press('Control+z');
      await expect(row(page, 'c1')).toHaveCount(0);
      expect(writes()).toHaveLength(0);
      expect(savedIds()).toEqual(['c1', 'c2', 'c3']);
    } finally { hold.release(); }
  });

  test('a highlight publication retry retires an offer created during receipt checks', async ({ page }) => {
    const target = project();
    target.transcript = null;
    target.captions = target.captions.map((caption, index) => ({
      ...caption, text: 'Caption ' + (index + 1), wordTiming: undefined, timingLocked: index === 2,
    }));
    target.captionAppearance = { ...target.captionAppearance!, highlightMode: 'word' };
    const routes = await stubHighlightRoutes(page, target);
    routes.terminal.add('c2');
    const receipts = deferredHighlight();
    const retry = deferredHighlight();
    const publicationIds: string[] = [];
    const checkedIds: string[] = [];
    await page.route('**/api/projects/landscape/caption-word-timing/batch-apply', async (route) => {
      publicationIds.push(route.request().postDataJSON().requestId);
      if (publicationIds.length === 1) return route.fulfill({ status: 503, json: { error: 'Synthetic publication failure' } });
      await retry.promise;
      await route.fallback();
    });
    await page.route('**/api/projects/landscape/caption-word-timing/publication/**', async (route) => {
      checkedIds.push(new URL(route.request().url()).pathname.split('/').at(-1)!);
      await receipts.promise;
      await route.fulfill({ json: { committed: false } });
    });
    try {
      await openProject(page);
      await page.locator('.stage-rail').getByRole('button', { name: 'Appearance', exact: true }).click();
      await expandAppearanceSection(page, 'words');
      await page.getByRole('button', { name: 'Apply to all captions', exact: true }).click();
      await expect.poll(() => checkedIds.length).toBe(1);
      await edit(page, 'c2', 'Delete caption');
      await expect(undo(page)).toBeVisible();
      expect(publicationIds).toHaveLength(1);

      receipts.release();
      await expect.poll(() => publicationIds.length).toBe(2);
      expect(publicationIds[1]).toBe(publicationIds[0]);
      expect(checkedIds).toEqual([publicationIds[0], publicationIds[0], publicationIds[0]]);
      await expect(toast(page)).toHaveCount(0, { timeout: 1500 });
      await expect(row(page, 'c2')).toHaveCount(0);
      retry.release();
      await expect.poll(() => routes.committed.length).toBe(1);
    } finally {
      receipts.release();
      retry.release();
    }
  });

  test('native text Undo and composition keys never invoke the structure offer', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c1', 'Delete caption');
    const field = row(page, 'c2').locator('textarea');
    const text = await field.inputValue();
    await field.press('End');
    await page.keyboard.insertText('!');
    await expect(field).toHaveValue(`${text}!`);
    await page.keyboard.press('Control+z');
    await expect(field).toHaveValue(text);
    const trigger = row(page, 'c2').locator('.row-more');
    await trigger.focus();
    const consumed = await trigger.evaluate((node) => {
      const key = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(key, 'keyCode', { value: 229 });
      return !node.dispatchEvent(key);
    });
    expect(consumed).toBe(false);
    await expect(undo(page)).toBeVisible();
    await expect(row(page, 'c1')).toHaveCount(0);
  });

  test('open menus and modals, Appearance controls, and Fine timing protect shortcut ownership', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c1', 'Delete caption');
    const trigger = row(page, 'c2').locator('.row-more');
    await trigger.click();
    await expect(page.locator('.caption-action-menu:not([inert])')).toBeVisible();
    const bodyUndo = () => page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'z', ctrlKey: true, bubbles: true, cancelable: true,
    })));
    expect(await bodyUndo()).toBe(true);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+f');
    await expect(page.locator('[aria-modal="true"]')).toBeVisible();
    expect(await bodyUndo()).toBe(true);
    await page.keyboard.press('Escape');
    await page.locator('.stage-rail').getByRole('button', { name: 'Appearance', exact: true }).click();
    expect(await bodyUndo()).toBe(true);
    await undo(page).focus();
    await expect(undo(page)).toBeFocused();
    await page.keyboard.press('Control+z');
    await expect(row(page, 'c1')).toHaveCount(0);
    const close = page.locator('.workspace-inspector [data-workspace-close]');
    await close.focus();
    await page.keyboard.press('Control+z');
    await close.click();
    await page.getByRole('button', { name: 'Fine timing', exact: true }).click();
    await trigger.focus();
    await page.keyboard.press('Control+z');
    await expect(undo(page)).toBeVisible();
    await expect(row(page, 'c1')).toHaveCount(0);
  });

  test('Review Undo recovers the flagged queue at completion without seeking, playing or rearming a loop', async ({ page }, info) => {
    await page.setViewportSize({ width: 800, height: 850 });
    project().captions.forEach((caption, index) => { caption.approved = index !== 0; });
    state.profile.preferences.autoLoopReview = true;
    await openProject(page);
    await page.locator('.stage-rail').getByRole('button', { name: /^Review/ }).click();
    await expect(row(page, 'c1')).toBeVisible();
    await edit(page, 'c1', 'Delete caption');
    await expect(page.getByRole('region', { name: 'All flagged captions reviewed', exact: true })).toBeVisible();
    await expect(undo(page)).toBeVisible();
    await page.locator('video').evaluate((video: HTMLVideoElement) => video.pause());
    const clock = await media(page);
    const events: string[] = [];
    await page.exposeFunction('countUndoMediaEvent', (name: string) => events.push(name));
    await page.locator('video').evaluate((video: HTMLVideoElement) => {
      const observed = window as Window & { countUndoMediaEvent(name: string): Promise<void> };
      for (const name of ['seeking', 'play']) video.addEventListener(name, () => void observed.countUndoMediaEvent(name));
    });
    await page.screenshot({ path: info.outputPath('caption-structure-undo-review-800x850.png') });
    await undo(page).click();
    await expect(row(page, 'c1')).toHaveClass(/selected-range/);
    await expect(page.getByRole('button', { name: 'Approve & next', exact: true })).toBeVisible();
    await page.clock.runFor(750);
    expect(await media(page)).toEqual(clock);
    expect(events).toEqual([]);

    // Continue normal playback past the restored cue. A rearmed Review loop
    // would seek back at the cue's end, even if Undo left the video paused.
    await page.locator('video').evaluate((video: HTMLVideoElement) => video.play());
    await expect.poll(async () => (await media(page)).time).toBeGreaterThan(1.3);
    expect(events).toEqual(['play']);
  });

  test('an active Undo toast keeps its language after a switch in Settings', async ({ page }) => {
    await openProject(page);
    await edit(page, 'c1', 'Delete caption');
    await expect(toast(page).locator('span')).toHaveText('Caption 1 deleted.');
    await tools(page).click();
    await page.getByRole('menuitem', { name: /^Settings/ }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('button', { name: 'Profile', exact: true }).click();
    await settings.getByRole('button', { name: 'ខ្មែរ', exact: true }).click();

    await expect(page.locator('html')).toHaveAttribute('lang', 'km');
    await expect(toast(page).locator('span')).toHaveText('Caption 1 deleted.', { timeout: 1500 });
    await expect(toast(page)).toHaveAttribute('lang', 'en');
    await expect(undo(page)).toHaveText('Undo');
    await expect(undo(page)).toHaveAccessibleName('Undo caption deletion');
    await expect(toast(page).getByRole('button', { name: 'Dismiss caption edit notice' })).toHaveCount(1);
  });

  test('the Khmer offer has localized copy and accessible actions and responds to Command+Z', async ({ page }) => {
    state.profile.preferences.interfaceLanguage = 'km';
    await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }));
    await openProject(page);
    await edit(page, 'c1', 'លុបឃ្លា');
    await expect(toast(page)).toContainText('បានលុបឃ្លាអក្សររត់ទី');
    await expect(undo(page)).toHaveAccessibleName('ត្រឡប់ការលុបឃ្លាអក្សររត់វិញ');
    await expect(toast(page).getByRole('button', { name: 'បិទសារអំពីការកែអក្សររត់' })).toBeVisible();
    await row(page, 'c2').locator('.row-more').focus();
    await page.keyboard.press('Meta+z');
    await expect(row(page, 'c1')).toBeVisible();
    await expect(notice(page)).toHaveText('បានស្ដារឃ្លាអក្សររត់វិញ។');

    await page.getByLabel('បើកឧបករណ៍គម្រោង', { exact: true }).click();
    await page.getByRole('menuitem', { name: 'ការណែនាំ', exact: true }).click();
    const shortcuts = page.locator('.guide-shortcuts');
    await shortcuts.locator('summary').click();
    await expect(shortcuts).toContainText('Command+Z');
    await expect(shortcuts).toContainText('ត្រឡប់ការលុប បំបែក ឬបញ្ចូលឃ្លាអក្សររត់ចុងក្រោយវិញ');
  });
});

base('Undo before autosave keeps the original captions and creates no History checkpoint on the real API', async ({ page, context }) => {
  base.setTimeout(60_000);
  const harness = requireHarnessConfig();
  const root = await prepareOwnedStateRoot(harness, 'structure-undo-history-');
  const uploads = path.join(root, 'uploads');
  const projects = path.join(root, 'data', 'projects');
  await Promise.all([fs.mkdir(uploads, { recursive: true }), fs.mkdir(projects, { recursive: true })]);
  const id = 'structure-undo-history';
  const filename = `${id}.mp4`;
  const mediaFile = path.join(uploads, filename);
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    'color=0x204060:s=640x360:r=25:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mediaFile,
  ], { timeout: 30_000, windowsHide: true });
  const size = (await fs.stat(mediaFile)).size;
  const seeded: CaptionProject = {
    id, title: 'Audit history', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    media: { filename, originalName: filename, mimeType: 'video/mp4', size, url: `/media/${filename}` },
    mode: 'phrase', transcript: null, engineVersion: '0.7.10',
    captions: [
      { id: 'c1', startMs: 200, endMs: 1000, text: 'First caption' },
      { id: 'c2', startMs: 1050, endMs: 2400, text: 'Second caption' },
    ],
  };
  await Promise.all([
    fs.writeFile(path.join(projects, `${id}.json`), JSON.stringify(seeded)),
    fs.writeFile(path.join(projects, 'order.json'), JSON.stringify([id])),
    fs.writeFile(path.join(projects, '.per-project-v1'), 'fixture\n'),
  ]);
  const api = await startOwnedApi(root);
  try {
    await installBrowserNetworkGuard(context, harness);
    await page.addInitScript(() => {
      for (const key of ['sthang:first-run-dismissed:v1', 'sthang:project-guide-seen:v1', 'kcs:profile-migrated:v1']) localStorage.setItem(key, '1');
      Object.defineProperty(window, 'EventSource', { value: undefined });
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    const captionPath = `/api/projects/${id}/captions`;
    const writes: { captions: CaptionSegment[]; source: string; recordCorrections: boolean }[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT' && new URL(request.url()).pathname === captionPath) writes.push(request.postDataJSON());
    });
    const nextSave = () => page.waitForResponse((response) =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname === captionPath);
    const history = () => page.evaluate(async (projectId) => {
      const response = await fetch(`/api/projects/${projectId}/history`);
      if (!response.ok) throw new Error(`History request failed with status ${response.status}`);
      return await response.json() as ProjectHistoryEntry[];
    }, id);

    await openProject(page, 'history');
    await edit(page, 'c1', 'Delete caption');
    await expect(row(page, 'c1')).toHaveCount(0);
    await page.clock.runFor(2400);
    expect(writes).toHaveLength(0);
    const reverted = nextSave();
    await undo(page).click();
    await expect(row(page, 'c1')).toBeVisible();
    await page.clock.runFor(2500);
    expect((await reverted).status()).toBe(200);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ captions: seeded.captions, source: 'autosave', recordCorrections: false });
    expect(await history()).toEqual([]);
    await openProject(page, 'history');
    await expect(row(page, 'c1')).toBeVisible();

    // A committed deletion proves the same real History endpoint observes a
    // structural checkpoint when one is actually created.
    await edit(page, 'c1', 'Delete caption');
    const committed = nextSave();
    await dismiss(page);
    await page.clock.runFor(2500);
    expect((await committed).status()).toBe(200);
    expect(await history()).toMatchObject([{ source: 'autosave', captionCount: 2 }]);
    await openProject(page, 'history');
    await expect(row(page, 'c1')).toHaveCount(0);
    await expect(row(page, 'c2')).toBeVisible();
  } finally {
    await cleanupOwnedApiClients(api, [() => closeOwnedBrowserContext(context)]);
    await stopOwnedApi(api);
    await fs.rm(verifyOwnedStateRoot(root, harness), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
