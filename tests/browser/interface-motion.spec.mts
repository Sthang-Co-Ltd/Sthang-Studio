import type { Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import { openPanelArrangement } from './editor-layout-tools.mjs';
import { webSourceIdentity } from '../../scripts/web-runtime-identity.mjs';
import { cleanFixtures, installFixture, openProject, prepareFixtures, type FixtureState } from './fixtures.mjs';

test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);
let state: FixtureState;
test.beforeEach(async ({ page }) => {
  state = await installFixture(page);
  state.profile.preferences.autosaveDelayMs = 60_000;
});
const tools = (page: Page) => page.getByLabel('Open project tools', { exact: true });
const save = (page: Page) => page.locator('.save-action');
const optionGroups = (page: Page) => page.locator('.caption-appearance-workspace > .appearance-option-group');

async function openAppearance(page: Page) {
  await openProject(page);
  await page.locator('.stage-rail').getByRole('button', { name: 'Appearance', exact: true }).click();
  await expect(optionGroups(page)).toHaveCount(4);
}

test('Appearance Motion interpolates in both directions and releases clipping when open', async ({ page, browser }, info) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openAppearance(page);
  expect(await page.evaluate(() => CSS.supports('(interpolate-size: allow-keywords) and selector(::details-content) and (transition-behavior: allow-discrete) and (interactivity: inert)'))).toBe(true);
  await info.attach('browser-engine', { body: `${browser.browserType().name()} ${browser.version()}`, contentType: 'text/plain' });

  const disclosure = page.locator('.appearance-motion-disclosure');
  const summary = disclosure.locator(':scope > summary');
  await summary.evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.screenshot({ path: info.outputPath('appearance-motion-closed-1440.png') });

  // Chromium does not expose the UA details slot in getAnimations(). Read its
  // used block size across rendered frames while the native toggle is in flight.
  const toggle = () => summary.evaluate(async (node: HTMLElement) => {
    const details = node.closest('details')!;
    const body = details.querySelector('.appearance-option-body')!;
    const read = () => {
      const style = getComputedStyle(details, '::details-content');
      return { height: parseFloat(style.blockSize), overflow: style.overflow };
    };
    const before = read();
    node.click();
    const start = read();
    const style = getComputedStyle(details, '::details-content');
    const transitions = style.transitionProperty.split(', ');
    const duration = style.transitionDuration.split(', ')[transitions.indexOf('block-size')];
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return { before, start, middle: read(), naturalHeight: body.getBoundingClientRect().height, duration };
  });

  const opening = await toggle();
  expect(opening.duration).toBe('0.18s');
  expect(opening.before.height).toBe(0);
  expect(opening.middle.height).toBeGreaterThan(opening.start.height);
  expect(opening.middle.height).toBeLessThan(opening.naturalHeight);
  expect(opening.middle.overflow).toBe('clip');
  await expect.poll(() => disclosure.evaluate((node) => getComputedStyle(node, '::details-content').overflow)).toBe('visible');
  expect(await disclosure.evaluate((node) => parseFloat(getComputedStyle(node, '::details-content').blockSize))).toBeCloseTo(opening.naturalHeight, 1);

  const choice = disclosure.getByRole('button', { name: 'Fade', exact: true });
  await expect(choice).toBeVisible();
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await summary.focus();
  await page.keyboard.press('Tab');
  const firstChoice = disclosure.getByRole('button', { name: 'None', exact: true });
  await expect(firstChoice).toBeFocused();
  expect(await firstChoice.evaluate((node) => getComputedStyle(node).outlineStyle)).not.toBe('none');
  await page.screenshot({ path: info.outputPath('appearance-motion-open-1440.png') });

  await summary.focus();
  const closing = await toggle();
  expect(closing.duration).toBe('0.14s');
  expect(closing.middle.height).toBeGreaterThan(0);
  expect(closing.middle.height).toBeLessThan(closing.start.height);
  expect(closing.middle.overflow).toBe('clip');
  await expect.poll(() => disclosure.evaluate((node) => getComputedStyle(node, '::details-content').blockSize)).toBe('0px');
  await expect(choice).toBeHidden();
  await expect(summary).toBeFocused();
});

test('Tab skips Appearance Motion controls from the moment it collapses', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openAppearance(page);
  // Keep the close in flight on loaded CI workers. The motion-duration test
  // above covers the actual 140 ms production timing.
  await page.addStyleTag({ content: '.caption-appearance-workspace { --studio-motion-out: 1s; }' });
  const disclosure = page.locator('.appearance-motion-disclosure');
  const summary = disclosure.locator(':scope > summary');
  await summary.focus();
  await page.keyboard.press('Space');
  await expect(disclosure).toHaveAttribute('open');
  const firstChoice = disclosure.getByRole('button', { name: 'None', exact: true });
  await page.keyboard.press('Tab');
  await expect(firstChoice).toBeFocused();
  await expect.poll(() => disclosure.evaluate((node) => getComputedStyle(node, '::details-content').overflow)).toBe('visible');

  await summary.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  const collapsed = await disclosure.evaluate((node) => ({
    open: node.hasAttribute('open'),
    holdingLayout: getComputedStyle(node, '::details-content').contentVisibility === 'visible',
    focusedInside: node.contains(document.activeElement),
    focusOnControl: document.activeElement instanceof HTMLElement
      && document.activeElement.matches('button, summary, input, select, a[href]'),
  }));
  expect(collapsed).toEqual({ open: false, holdingLayout: true, focusedInside: false, focusOnControl: true });
  const focused = await page.evaluateHandle(() => document.activeElement);
  await expect.poll(() => disclosure.evaluate((node) => getComputedStyle(node, '::details-content').contentVisibility)).toBe('hidden');
  expect(await focused.evaluate((node) => document.activeElement === node)).toBe(true);
  await focused.dispose();
});

test('Appearance Motion opens and closes at once with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openAppearance(page);
  const sizes = await page.locator('.appearance-motion-disclosure').evaluate((details) => {
    const summary = details.querySelector('summary')!;
    const body = details.querySelector('.appearance-option-body')!;
    const closedHeight = details.clientHeight;
    summary.click();
    const openBodyHeight = details.clientHeight - summary.offsetHeight;
    const naturalHeight = body.getBoundingClientRect().height;
    const duration = getComputedStyle(details, '::details-content').transitionDuration;
    summary.click();
    return { closedHeight, openBodyHeight, naturalHeight, duration, collapsedHeight: details.clientHeight };
  });
  expect(sizes.duration).toBe('0s');
  expect(sizes.openBodyHeight).toBeGreaterThan(0);
  expect(Math.abs(sizes.openBodyHeight - sizes.naturalHeight)).toBeLessThanOrEqual(1);
  expect(sizes.collapsedHeight).toBe(sizes.closedHeight);
});

test('Appearance disclosures keep their touch targets and fit at 390px', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openAppearance(page);
  for (const disclosure of await optionGroups(page).all()) {
    const summary = disclosure.locator(':scope > summary');
    expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (await disclosure.getAttribute('open') === null) await summary.click();
    await expect(disclosure).toHaveAttribute('open');
    await expect.poll(() => disclosure.evaluate((node) => getComputedStyle(node, '::details-content').overflow)).toBe('visible');
    expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await disclosure.evaluate((node) => node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.screenshot({ path: info.outputPath('appearance-disclosures-open-390.png') });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

for (const width of [1440, 390]) test(`menus can reverse dismissal without stale cleanup or moving evidence at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 1000 });
  await openProject(page);
  const expected = webSourceIdentity(process.cwd());
  const actual = await page.evaluate(async () => (await fetch('/studio-web-identity.json')).json());
  expect(actual.buildId).toBe(expected.buildId);
  await info.attach('frontend-identity', { body: JSON.stringify({ buildId: actual.buildId, version: actual.version }), contentType: 'application/json' });
  await page.evaluate(() => { (window as any).__motionVideo = document.querySelector('video'); (window as any).__motionList = document.querySelector('.caption-panel'); });
  const before = await page.locator('.media-stage').boundingBox();
  await tools(page).click();
  await expect(page.getByRole('menuitem', { name: /^History/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tools(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(tools(page)).toBeFocused();
  // Reopen while the previous exit may still be painted; avoid click stability waits.
  await tools(page).evaluate((node: HTMLElement) => node.click());
  await expect(tools(page)).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => page.locator('.workspace-tools-popover').evaluate((node) => node.getAnimations().length)).toBe(0);
  await expect(page.getByRole('menuitem', { name: /^History/ })).toBeVisible();
  expect(await page.locator('.media-stage').boundingBox()).toEqual(before);
  expect(await page.evaluate(() => (window as any).__motionVideo === document.querySelector('video') && (window as any).__motionList === document.querySelector('.caption-panel'))).toBe(true);
  await page.screenshot({ path: info.outputPath(`tools-${width}.png`) });
  await page.keyboard.press('Escape');
  await expect(page.locator('.workspace-tools-menu')).not.toHaveAttribute('open');
});

for (const menu of ['tools', 'row']) test(`${menu} menu never consumes the topmost dialog's Escape`, async ({ page }) => {
  await openProject(page);
  if (menu === 'tools') await tools(page).click();
  else await page.getByLabel('More actions for caption 1', { exact: true }).click();
  await page.keyboard.press('Control+f');
  const dialog = page.getByRole('dialog', { name: 'Correct everywhere', exact: true });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  // Only the dialog dismissed. The underlying menu still gets its own Escape.
  await expect(menu === 'tools' ? tools(page) : page.getByLabel('More actions for caption 1', { exact: true })).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

for (const reduced of [false, true]) test(`sheet dismissal releases focus and rapid reopening survives, reduced motion ${reduced}`, async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
  await page.setViewportSize({ width: reduced ? 390 : 1440, height: 1000 });
  await openProject(page);
  await tools(page).click();
  await page.getByRole('menuitem', { name: /^History/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Project history', exact: true });
  await expect(dialog).toBeVisible();
  if (reduced) expect(await dialog.evaluate((node) => node.getAnimations().length)).toBe(0);
  await page.keyboard.press('Escape');
  await expect(tools(page)).toBeFocused();
  await expect(page.locator('[aria-modal=true]')).toHaveCount(0);
  await tools(page).evaluate((node: HTMLElement) => node.click());
  await page.getByRole('menuitem', { name: /^History/ }).evaluate((node: HTMLElement) => node.click());
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate((node) => node.getAnimations().length)).toBe(0);
  await expect(dialog.getByRole('button', { name: 'Close history', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  await page.screenshot({ path: info.outputPath(`history-${reduced ? 'reduced-mobile' : 'desktop'}.png`) });
  await page.keyboard.press('Escape');
  await expect(page.locator('.history-modal')).toHaveCount(0);
});

test('native arrangement dismissal is semantic immediately and early drag retains viewport coordinates', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1041 });
  await openProject(page);
  const panel = page.getByRole('region', { name: 'Arrange panels', exact: true });
  for (let count = 0; count < 3; count++) {
    await openPanelArrangement(page);
    await expect(panel).toBeVisible();
    await panel.getByLabel('Close panel arrangement', { exact: true }).evaluate((node: HTMLElement) => node.click());
    await expect(panel).toHaveCount(0);
  }
  await openPanelArrangement(page);
  await expect(panel).toBeVisible();
  // Keep the content mid-entrance while checking the real ghost's positioning.
  await page.locator('.editor-arrange-content').evaluate((node) => {
    const motion = node.animate([{ transform: 'scale(.98)' }, { transform: 'none' }], { duration: 1000, fill: 'both' });
    motion.pause(); motion.currentTime = 100;
  });
  const handle = panel.getByRole('button', { name: 'Drag Preview panel to reorder', exact: true });
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const pointer = { x: box.x + box.width / 2 + 30, y: box.y + box.height / 2 + 12 };
  await page.mouse.move(pointer.x, pointer.y);
  const ghost = page.locator('.editor-panel-ghost');
  await expect(ghost).toBeVisible();
  expect(await panel.evaluate((node) => getComputedStyle(node).transform)).toBe('none');
  expect(await ghost.evaluate((node) => Boolean(node.closest('.editor-arrange-content')))).toBe(false);
  await page.keyboard.press('Escape'); await page.mouse.up();
  await expect(ghost).toHaveCount(0);
});

test('press feedback leaves neighboring actions fixed and disabled Save remains inert', async ({ page }) => {
  await openProject(page);
  const exportButton = page.locator('.stage-rail').getByRole('button', { name: 'Export', exact: true });
  const before = await save(page).boundingBox();
  const box = (await exportButton.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  await expect.poll(() => exportButton.evaluate((node) => getComputedStyle(node).translate)).toBe('0px 1px');
  expect(await save(page).boundingBox()).toEqual(before);
  await page.mouse.move(1, 1); await page.mouse.up();
  const disabled = (await save(page).boundingBox())!;
  await page.mouse.move(disabled.x + disabled.width / 2, disabled.y + disabled.height / 2); await page.mouse.down();
  expect(await save(page).evaluate((node) => getComputedStyle(node).translate)).toBe('none');
  await page.mouse.up();
});

for (const action of ['button', 'keyboard', 'keyboard with increased letter spacing']) test(`manual ${action} save confirms only after acknowledgement and clears on a new edit`, async ({ page }, info) => {
  const gate = deferred();
  let entered = false;
  await page.route('**/api/projects/landscape/captions', async (route) => {
    entered = true;
    const body = route.request().postDataJSON();
    const reply = { ...structuredClone(state.projects[0]), captions: body.captions, updatedAt: '2026-11-06T01:00:00.000Z' };
    await gate.promise;
    state.projects[0] = reply;
    await route.fulfill({ json: { project: reply, correctionsCreated: 0 } });
  });
  try {
    await openProject(page);
    await expect(save(page)).not.toHaveAttribute('data-save-confirmed');
    await page.keyboard.press('Control+s');
    await expect(save(page)).not.toHaveAttribute('data-save-confirmed');
    const field = page.getByLabel('Caption 1 text', { exact: true });
    if (action === 'keyboard with increased letter spacing') {
      await page.addStyleTag({ content: '.save-action-label { letter-spacing: 3px; }' });
    }
    await field.fill('Explicitly saved sample');
    const width = (await save(page).boundingBox())!.width;
    if (action === 'button') await save(page).click(); else await page.keyboard.press('Control+s');
    await expect.poll(() => entered).toBe(true);
    await expect(save(page)).toHaveAttribute('aria-busy', 'true');
    await expect(save(page)).not.toHaveAttribute('data-save-confirmed');
    gate.resolve();
    await expect(save(page)).toHaveAttribute('data-save-confirmed', 'true');
    expect((await save(page).boundingBox())!.width).toBe(width);
    await expect(save(page).getByRole('status')).toHaveText('Changes saved.');
    await page.screenshot({ path: info.outputPath(`saved-${action}.png`) });
    await field.fill('A newer unsaved edit');
    await expect(save(page)).not.toHaveAttribute('data-save-confirmed');
  } finally { gate.resolve(); }
});

for (const outcome of ['failure', 'newer-edit']) test(`manual save never confirms ${outcome}`, async ({ page }) => {
  const gate = deferred();
  let entered = false;
  await page.route('**/api/projects/landscape/captions', async (route) => {
    entered = true;
    const body = route.request().postDataJSON();
    await gate.promise;
    if (outcome === 'failure') return route.fulfill({ status: 503, json: { error: 'Synthetic save failure' } });
    state.projects[0] = { ...state.projects[0], captions: body.captions, updatedAt: '2026-11-06T01:00:00.000Z' };
    return route.fulfill({ json: { project: state.projects[0], correctionsCreated: 0 } });
  });
  try {
    await openProject(page);
    const field = page.getByLabel('Caption 1 text', { exact: true });
    await field.fill('Submitted sample');
    await page.keyboard.press('Control+s');
    await expect.poll(() => entered).toBe(true);
    if (outcome === 'newer-edit') await field.fill('Newer sample must remain unsaved');
    gate.resolve();
    await expect(save(page)).not.toHaveAttribute('aria-busy');
    await expect(save(page)).not.toHaveAttribute('data-save-confirmed');
    await expect(save(page)).toContainText('Save');
    if (outcome === 'failure') await expect(page.getByRole('button', { name: 'Retry save', exact: true })).toBeVisible();
    else await expect(field).toHaveValue('Newer sample must remain unsaved');
  } finally { gate.resolve(); }
});

test('background text-commit saving stays quiet', async ({ page }) => {
  await openProject(page);
  await page.getByLabel('Caption 1 text', { exact: true }).fill('Automatically saved sample');
  await page.getByLabel('Caption 2 text', { exact: true }).focus();
  await expect(save(page)).toBeDisabled();
  await expect(save(page)).toContainText('Saved');
  await expect(save(page)).not.toHaveAttribute('data-save-confirmed');
});

test('switching phone workspaces fades in place with a fixed touch target and workbench width', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 390, height: 1000 });
  await openProject(page);
  await page.addStyleTag({ content: '.inspector-content[data-workspace-enter] { --workspace-entry-duration: 10s !important; }' });
  await page.getByRole('button', { name: 'Accuracy', exact: true }).click();
  await page.getByRole('button', { name: 'Caption grouping', exact: true }).evaluate((button: HTMLElement) => button.click());
  const mode = page.locator('.inspector-content > .controls-card .mode-grid button').first();
  await expect(mode).toBeVisible();
  const geometry = await mode.evaluate((target) => {
    const panel = target.closest('.controls-card')!;
    const motion = panel.getAnimations().find((animation) =>
      animation instanceof CSSAnimation && animation.animationName === 'studio-workspace-fade');
    if (!motion) throw new Error('Expected Caption grouping to fade in');
    const workbench = panel.closest('.editor-workbench')!;
    const measure = () => ({
      workbenchWidth: workbench.scrollWidth,
      target: target.getBoundingClientRect().toJSON(),
    });
    motion.pause();
    motion.currentTime = 1000;
    const entering = measure();
    motion.finish();
    return { entering, settled: measure() };
  });
  expect(geometry.entering).toEqual(geometry.settled);
  expect(geometry.entering.target.height).toBeGreaterThanOrEqual(44);
});

test('desktop workspace switches slide forward and back', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openProject(page);
  const accuracy = page.getByRole('button', { name: 'Accuracy', exact: true });
  await accuracy.click();
  await page.getByRole('button', { name: 'Caption grouping', exact: true }).click();
  await expect(page.locator('.inspector-content > .controls-card')).toHaveCSS('animation-name', 'studio-workspace-forward');
  await accuracy.click();
  await expect(page.locator('.inspector-content > .accuracy-card')).toHaveCSS('animation-name', 'studio-workspace-back');
});

for (const [label, panelSelector, controlSelector] of [
  ['Review', '.review-card.review-active', '.review-approve-next'],
  ['Export', '.export-workspace', 'select'],
] as const) test(`opening ${label} leaves its phone touch target fixed during motion`, async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 390, height: 1050 });
  await openProject(page);
  await page.addStyleTag({ content: '.inspector-content[data-workspace-enter] { --workspace-entry-duration: 10s !important; }' });
  await page.locator(`.stage-rail [data-stage="${label.toLowerCase()}"]`).click();
  const control = page.locator(panelSelector).locator(controlSelector).first();
  await expect(control).toBeVisible();
  const geometry = await control.evaluate((target, selector) => {
    const panel = target.closest(selector)!;
    const entry = panel.getAnimations().find((animation) =>
      animation instanceof CSSAnimation && animation.animationName.startsWith('studio-workspace-'));
    if (!entry) throw new Error('Expected the workspace entrance animation');
    entry.pause();
    entry.currentTime = 1000;
    const measure = () => {
      const { x, y, width, height } = target.getBoundingClientRect();
      return { x, y, width, height };
    };
    const entering = measure();
    entry.finish();
    return { entering, settled: measure() };
  }, panelSelector);
  expect(geometry.entering).toEqual(geometry.settled);
  expect(geometry.entering.height).toBeGreaterThanOrEqual(44);
});
