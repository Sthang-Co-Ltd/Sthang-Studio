import { expect, test as base } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { cleanFixtures, deferredPreview, installFixture, openProject, prepareFixtures, seek } from './fixtures.mjs';
import { closeOwnedBrowserContext } from './owned-browser-routes.mjs';
import { km } from '../../apps/web/src/i18n/messages/km/index.js';

const test = base.extend({ context: async ({ context }, use) => {
  try { await use(context); } finally { await closeOwnedBrowserContext(context); }
} });
test.beforeAll(prepareFixtures);
test.afterAll(cleanFixtures);

for (const width of [320, 1440]) test(`Compare looks freezes one picture and applies only the chosen decoration at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
  const state = await installFixture(page);
  if (width === 320) state.profile.preferences.interfaceLanguage = 'km';
  const baseline = structuredClone(state.projects[0].captionAppearance!);
  const writes = () => state.requests.filter((request) => request.method === 'PUT' && request.path.endsWith('/appearance'));
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const trigger = page.getByRole('button', { name: width === 320 ? km.appearance.looks.compare : 'Compare looks', exact: true });
  const expectVisibleFocus = async () => {
    await expect(trigger).toBeFocused();
    await expect.poll(() => trigger.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return [rect.top + 2, rect.bottom - 2].every(y => button.contains(document.elementFromPoint(rect.x + rect.width / 2, y)));
    })).toBe(true);
  };
  const section = page.locator('.look-comparison');
  const current = section.locator('.look-comparison-switch button').first();
  const candidate = section.locator('.look-comparison-switch button').last();
  const video = page.locator('video');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState >= 2 && !el.seeking)).toBe(true);
  const timestamp = await video.evaluate((el: HTMLVideoElement) => el.currentTime);
  await trigger.press('Enter');
  const close = page.getByRole('button', { name: width === 320 ? km.appearance.looks.close : 'Close comparison', exact: true });
  await expect(close).toBeFocused();
  await close.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(section).toHaveCount(0);
  await trigger.press('Enter');
  if (width === 1440) {
    const picker = section.getByRole('combobox');
    await picker.press('Alt+ArrowDown');
    await expect.poll(() => picker.evaluate((el) => el.matches(':open'))).toBe(true);
    await page.keyboard.press('Escape');
    await expect.poll(() => picker.evaluate((el) => el.matches(':open'))).toBe(false);
    await expect(section).toBeVisible();
  }
  await section.getByRole('combobox').press('Escape');
  await expect(trigger).toBeFocused();
  await expect(section).toHaveCount(0);
  await trigger.press('Enter');
  await section.getByRole('combobox').selectOption('solid-box');
  const candidateName = await section.locator('option:checked').innerText();
  const sampleName = section.locator('figcaption strong');
  await expect(sampleName).toHaveText(candidateName);
  await expect(section.locator('.look-comparison-apply')).toHaveCSS('background-color', 'rgb(215, 255, 79)');
  await expect(candidate.locator('svg')).toBeVisible();
  await expect(current.locator('svg')).toBeHidden();
  const surface = section.locator('canvas');
  const still = await surface.evaluate((el: HTMLCanvasElement) => el.toDataURL());
  const caption = section.locator('.look-comparison-caption > span');
  const text = await caption.textContent();
  const registration = () => surface.evaluate((el) => {
    const frame = el.getBoundingClientRect();
    const panel = el.closest('.look-comparison')!.getBoundingClientRect();
    return { x: frame.x - panel.x, y: frame.y - panel.y, width: frame.width, height: frame.height };
  });
  const box = await registration();
  const paint = await caption.evaluate((el) => getComputedStyle(el).backgroundColor);
  await current.press('Enter');
  await expect(sampleName).not.toHaveText(candidateName);
  await expect(current.locator('svg')).toBeVisible();
  await expect(candidate.locator('svg')).toBeHidden();
  await expect(caption).not.toHaveCSS('background-color', paint);
  await expect(caption).toHaveText(text!);
  await candidate.press('Space');
  await expect(sampleName).toHaveText(candidateName);
  await expect(caption).toHaveCSS('background-color', paint);
  expect(await surface.evaluate((el: HTMLCanvasElement) => el.toDataURL())).toBe(still);
  expect(await registration()).toEqual(box);
  expect(await section.evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBeLessThanOrEqual(1);
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual((await section.boundingBox())!.width + 1);
  expect(await video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBe(timestamp);
  expect(writes()).toHaveLength(0);
  await section.evaluate((el) => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
  await section.screenshot({ path: info.outputPath('look-comparison-' + width + '.png') });
  await candidate.press('Escape');
  await expectVisibleFocus();
  expect(writes()).toHaveLength(0);
  await trigger.press('Enter');
  await section.getByRole('combobox').selectOption('solid-box');
  await section.getByRole('button', { name: width === 320 ? km.appearance.looks.applyCandidate : 'Apply candidate', exact: true }).click();
  await expectVisibleFocus();
  await expect.poll(() => writes().length).toBe(1);
  expect(writes()[0].body.appearance).toMatchObject({ backgroundEnabled: true, fontFamily: baseline.fontFamily, positionBottomPct: baseline.positionBottomPct });
});

for (const locale of ['en', 'km'] as const) test(`Compare shows no invented wording for a blank cue in ${locale}`, async ({ page }) => {
  const state = await installFixture(page);
  state.profile.preferences.interfaceLanguage = locale;
  state.projects[0].captions[0].text = locale === 'km' ? '  ' : '';
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const trigger = page.locator('[data-look-comparison]');
  await trigger.click();
  const stage = page.locator('.media-stage .look-comparison-stage');
  await expect(stage).toHaveText(locale === 'km' ? km.appearance.looks.emptyCaption : 'Select a caption with text to compare looks.');
  await expect(stage).toHaveAttribute('aria-busy', 'false');
  await expect(stage.locator('img')).toHaveCount(0);
  await trigger.click();
  expect(state.requests.filter(r => r.method === 'PUT' && r.path.endsWith('/appearance'))).toHaveLength(0);
  expect(state.requests.filter(r => r.path.endsWith('/preview') && r.body.captions?.[0]?.text === 'សួស្តី ពី Sthang Studio')).toHaveLength(0);
});

for (const width of [1440, 320]) test(`Compare paints the same Khmer cue in a gap and holds either native still at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 320 ? 844 : 1000 });
  const state = await installFixture(page);
  state.native = true;
  if (width === 320) state.profile.preferences.interfaceLanguage = 'km';
  const project = state.projects[0];
  const text = project.captions[0].text = width === 1440 ? 'សួស្តីកម្ពុជា\n' : 'សួស្តីកម្ពុជា';
  Object.assign(project.captionAppearance!, { fontSize1080: 90, positionBottomPct: 26, highlightMode: 'word', motionPreset: 'rise' });
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  await seek(page, 60);
  const video = page.locator('video');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused && !el.seeking && el.readyState >= 2)).toBe(true);
  const trigger = page.locator('.look-actions button').first();
  await trigger.press('Enter');
  await page.locator('.look-comparison select').selectOption('solid-box');
  const stage = page.locator('.media-stage .look-comparison-stage');
  const still = stage.locator('img');
  const hold = page.locator('.look-comparison-hold');
  const pixels = async (side: string) => {
    await expect(stage).toHaveAttribute('data-side', side);
    await expect(still).toHaveAttribute('alt', text);
    await expect(still).toHaveJSProperty('naturalWidth', 640);
    return still.getAttribute('src');
  };
  const candidate = await pixels('candidate');
  await expect(page.locator('.look-comparison-badge')).toContainText(await page.locator('.look-comparison option:checked').innerText());
  expect(await still.evaluate(img => img.getBoundingClientRect().width)).toBeCloseTo((await video.boundingBox())!.width);
  await hold.focus();
  await page.keyboard.down('Space');
  const current = await pixels('current');
  expect(current === candidate).toBe(false);
  await page.keyboard.up('Space');
  expect(await pixels('candidate') === candidate).toBe(true);
  const frames = () => state.requests.filter(r => r.path.endsWith('/preview') && r.body.paint === 'resting'
    && r.body.captions.length === 1 && r.body.captions[0].startMs === 0);
  const count = frames().length;
  expect(count).toBeGreaterThanOrEqual(2);
  for (const { body } of frames()) {
    expect(body.captions).toEqual([{ text, startMs: 0, endMs: 1000 }]);
    expect(body.appearance).toMatchObject({ positionBottomPct: 26, fontSize1080: 90, motionPreset: 'none', highlightMode: 'off' });
  }
  await hold.hover();
  await page.mouse.down();
  expect(await pixels('current') === current).toBe(true);
  await page.mouse.move(2, 2);
  await page.mouse.up();
  expect(await pixels('candidate') === candidate).toBe(true);
  await page.locator('.look-comparison-switch button').first().click();
  await hold.focus();
  await page.keyboard.down('Enter');
  expect(await pixels('candidate') === candidate).toBe(true);
  await page.keyboard.up('Enter');
  expect(await pixels('current') === current).toBe(true);
  expect(frames()).toHaveLength(count);
  await hold.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(stage).toHaveCount(0);
  await expect(video).toHaveJSProperty('paused', true);
  expect(await video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeCloseTo(0.06, 3);
  expect(state.requests.some(r => r.method === 'PUT' && r.path.endsWith('/appearance'))).toBe(false);
});

test('the settled Khmer still matches native playback before and after an explicit Apply', async ({ page }) => {
  const state = await installFixture(page);
  state.native = true;
  state.projects[0].captions[0].text = 'ជួបគ្នាថ្ងៃស្អែក';
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const live = page.locator('.native-caption-image');
  const image = page.locator('.look-comparison-stage img');
  await expect(live).toHaveJSProperty('naturalWidth', 640);
  const original = await live.getAttribute('src');
  await page.locator('[data-look-comparison]').click();
  await page.locator('.look-comparison select').selectOption('solid-box');
  await expect(image).toHaveJSProperty('naturalWidth', 640);
  const proposed = await image.getAttribute('src');
  expect(original === proposed).toBe(false);
  await page.locator('.look-comparison-switch button').first().click();
  await expect(image).toHaveJSProperty('naturalWidth', 640);
  expect(await image.getAttribute('src') === original).toBe(true);
  await page.locator('.look-comparison-apply').click();
  await expect(image).toHaveCount(0);
  await expect(live).toBeVisible();
  await expect.poll(async () => await live.getAttribute('src') === proposed).toBe(true);
  await expect(page.locator('video')).toHaveJSProperty('paused', true);
});

test('Compare pauses ordinary playback and returns it to the same player on Escape and Apply', async ({ page }) => {
  const state = await installFixture(page);
  state.native = true;
  const baseline = structuredClone(state.projects[0].captionAppearance!);
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const video = page.locator('video');
  const trigger = page.locator('.look-actions button').first();
  const writes = () => state.requests.filter(r => r.method === 'PUT' && r.path.endsWith('/appearance'));
  await video.evaluate((el: HTMLVideoElement) => { el.playbackRate = 0.25; return el.play(); });
  for (const action of ['cancel', 'apply']) {
    await trigger.click();
    await expect(video).toHaveJSProperty('paused', true);
    const time = await video.evaluate((el: HTMLVideoElement) => el.currentTime);
    await page.locator('.look-comparison select').selectOption('solid-box');
    await expect(page.locator('.look-comparison-stage img')).toHaveJSProperty('naturalWidth', 640);
    await expect(page.locator('.native-caption-image')).toBeHidden();
    expect(await video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBe(time);
    expect(writes()).toHaveLength(0);
    if (action === 'cancel') await page.locator('.look-comparison-hold').press('Escape');
    else await page.locator('.look-comparison-apply').press('Enter');
    await expect(trigger).toBeFocused();
    await expect(page.locator('.look-comparison-stage')).toHaveCount(0);
    await expect(video).toHaveJSProperty('paused', false);
    await expect(video).toHaveJSProperty('playbackRate', 0.25);
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(time);
  }
  await video.evaluate((el: HTMLVideoElement) => el.pause());
  await expect.poll(() => writes().length).toBe(1);
  expect(writes()[0].body.appearance).toMatchObject({ backgroundEnabled: true, highlightMode: baseline.highlightMode,
    motionPreset: baseline.motionPreset, fontFamily: baseline.fontFamily });
  await page.locator('.appearance-history button').first().click();
  await expect.poll(() => state.projects[0].captionAppearance).toEqual(baseline);
});

test('native play after a bounded replay resumes even when Escape comes from outside the Look section', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const state = await installFixture(page);
  state.profile.preferences.interfaceLanguage = 'km';
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const video = page.locator('video');
  await video.evaluate((el: HTMLVideoElement) => { el.playbackRate = 0.25; (document.activeElement as HTMLElement)?.blur(); });
  await page.keyboard.press('r');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && !el.seeking)).toBe(true);
  await video.press('Space');
  await expect(video).toHaveJSProperty('paused', true);
  await video.press('Space');
  await expect(video).toHaveJSProperty('paused', false);
  const trigger = page.locator('[data-look-comparison]');
  await trigger.click();
  await page.locator('.look-comparison select').selectOption('high-contrast');
  await expect(video).toHaveJSProperty('paused', true);
  const title = page.locator('.editor-preview-label');
  for (const text of ['.editor-pane-grip strong', '.look-comparison-badge', '.editor-enlarge-preview']) {
    await expect(title.locator(text)).toBeVisible();
    expect(await title.locator(text).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  const control = page.locator('.appearance-font-picker select');
  await control.press('Shift+Escape');
  await expect(page.locator('.look-comparison-stage')).toBeVisible();
  await control.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(page.locator('.look-comparison-stage')).toHaveCount(0);
  await expect(video).toHaveJSProperty('paused', false);
  await video.evaluate((el: HTMLVideoElement) => el.pause());
  await trigger.click();
  await page.locator('.look-comparison select').selectOption('solid-box');
  const slider = page.locator('.caption-appearance-workspace input[type=range]').first();
  await slider.press('ArrowRight');
  await expect(slider).toBeFocused();
  await expect(page.locator('.look-comparison-stage')).toHaveCount(0);
  await expect.poll(() => state.requests.filter(r => r.method === 'PUT' && r.path.endsWith('/appearance')).length).toBe(1);
  expect(state.projects[0].captionAppearance?.backgroundEnabled).toBe(false);
});

test('a late candidate cannot replace the selected look and a failed preview releases the player on Close', async ({ page }) => {
  const state = await installFixture(page);
  state.native = true;
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const trigger = page.locator('.look-actions button').first();
  const select = page.locator('.look-comparison select');
  const overlay = page.locator('.look-comparison-stage');
  const live = page.locator('.native-caption-image');
  await expect(live).toBeVisible();
  const original = await live.getAttribute('src');
  await trigger.click();
  const gate = deferredPreview();
  state.previewHold = async body => { if (body.appearance.backgroundEnabled) await gate.promise; };
  try {
    const pending = page.waitForRequest(r => r.url().endsWith('/preview') && r.postDataJSON().appearance.backgroundEnabled);
    await select.selectOption('solid-box');
    const request = await pending;
    await expect(overlay).toHaveAttribute('aria-busy', 'true');
    await select.selectOption('soft-shadow');
    await expect(overlay.locator('img')).toHaveJSProperty('naturalWidth', 640);
    const chosen = await overlay.locator('img').getAttribute('src');
    gate.resolve();
    expect(await request.response()).toBeNull();
    await expect(page.locator('.look-comparison-badge')).toContainText('Soft Shadow');
    expect(await overlay.locator('img').getAttribute('src') === chosen).toBe(true);
  } finally { gate.resolve(); }
  state.previewError = 'Synthetic paint failure';
  await select.selectOption('soft-glow');
  await expect(overlay.getByRole('status')).toContainText('Close comparison and try again');
  await expect(overlay.locator('img')).toHaveCount(0);
  await page.route('**/api/video-export/landscape/preview', route => {
    const { appearance } = route.request().postDataJSON();
    if (!appearance.backgroundEnabled) return route.fallback();
    const code = appearance.outlineWidth1080 ? 'font-unavailable' : 'CAPTION_OVERFLOW';
    return route.fulfill({ status: 400, json: { code, error: 'Simulated preview failure' } });
  });
  await select.selectOption('solid-box');
  await expect(overlay.getByRole('status')).toContainText('reduce the text size');
  await select.selectOption('high-contrast');
  await expect(overlay.getByRole('status')).toContainText('choose an available font');
  await trigger.click();
  await expect(overlay).toHaveCount(0);
  await expect(live).toBeVisible();
  expect(await live.getAttribute('src') === original).toBe(true);
  expect(state.requests.some(r => r.method === 'PUT' && r.path.endsWith('/appearance'))).toBe(false);
});

test('project swatches reuse a configured color as one undoable appearance edit', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await installFixture(page);
  const appearance = state.projects[0].captionAppearance!;
  appearance.outlineColor = '#426688';
  appearance.outlineWidth1080 = 3;
  appearance.glowEnabled = true;
  appearance.glowColor = '#426688';
  appearance.backgroundEnabled = true;
  appearance.backgroundColor = '#183828';
  appearance.highlightMode = 'word';
  appearance.highlightColor = '#EFBC39';
  const original = appearance.textColor;
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const open = page.getByRole('button', { name: /^#[A-F0-9]{6} · Project colors for Text color$/ });
  const input = page.getByLabel('Text color', { exact: true });
  await open.press('Enter');
  const palette = page.getByRole('group', { name: 'Project colors for Text color', exact: true });
  await expect(palette.getByRole('button', { name: original })).toHaveAttribute('aria-pressed', 'true');
  const reused = palette.getByRole('button', { name: '#426688' });
  await expect(reused).toHaveCount(1);
  await expect(palette.getByRole('button')).toHaveCount(4);
  await reused.press('Escape');
  await expect(open).toBeFocused();
  await open.press('Space');
  await open.locator('..').locator('..').screenshot({ path: info.outputPath('project-colors-390.png') });
  await reused.press('Enter');
  await expect(open).toBeFocused();
  await expect(input).toHaveValue('#426688');
  await expect.poll(() => state.projects[0].captionAppearance?.textColor).toBe('#426688');
  await page.locator('.appearance-history button').first().click();
  await expect(input).toHaveValue(original.toLowerCase());
  await page.locator('.appearance-more > summary').click();
  for (const label of ['Outline color', 'Background color', 'Glow color', 'Highlight color']) {
    const disclosure = page.getByRole('button', { name: new RegExp('^#[A-F0-9]{6} · Project colors for ' + label + '$') });
    await disclosure.press('Enter');
    const options = page.getByRole('group', { name: 'Project colors for ' + label, exact: true });
    await expect(options.getByRole('button', { pressed: true })).toHaveCount(1);
    if (label === 'Highlight color') {
      for (const width of [390, 1920]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1080 });
        await options.scrollIntoViewIfNeeded();
        for (const button of await options.getByRole('button').all()) {
          const box = (await button.boundingBox())!;
          const chip = (await button.locator('i').boundingBox())!;
          expect(Math.abs(chip.x + chip.width / 2 - box.x - box.width / 2)).toBeLessThanOrEqual(1);
          expect(Math.abs(chip.y + chip.height / 2 - box.y - box.height / 2)).toBeLessThanOrEqual(1);
        }
        await page.screenshot({ path: info.outputPath(`highlight-colors-${width}.png`) });
      }
    }
    await options.getByRole('button', { name: '#EFBC39' }).press('Escape');
    await expect(disclosure).toBeFocused();
  }
});

test('a long Khmer sample near the top of a narrow frame remains reachable on both sides', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const state = await installFixture(page);
  const text = 'អក្សរខ្មែរសម្រាប់វីដេអូ '.repeat(18).trim();
  state.projects[0].captions[0].text = text;
  state.projects[0].captionAppearance!.positionBottomPct = 82;
  await openProject(page);
  await page.getByLabel('Caption 1 text', { exact: true }).click();
  await page.locator('[data-stage=appearance]').click();
  await page.getByRole('button', { name: 'Compare looks' }).click();
  const panel = page.locator('.look-comparison');
  for (const side of ['Current', 'Candidate']) {
    await panel.getByRole('button', { name: side, exact: true }).click();
    const copy = panel.locator('.look-comparison-caption');
    await expect(copy).toHaveText(text);
    const reachable = await copy.evaluate((el) => {
      const frame = el.closest('.look-comparison-picture')!.getBoundingClientRect();
      const scroller = el.parentElement!;
      scroller.scrollTop = 0;
      const start = el.getBoundingClientRect().top;
      scroller.scrollTop = scroller.scrollHeight;
      const end = el.getBoundingClientRect().bottom;
      return { start: start >= frame.top - 1, end: end <= frame.bottom + 1 };
    });
    expect(reachable).toEqual({ start: true, end: true });
    const scroller = panel.getByRole('region');
    await panel.getByRole('button', { name: 'Current', exact: true }).focus();
    await page.keyboard.press('Shift+Tab');
    await expect(scroller).toBeFocused();
    await expect.poll(() => scroller.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await scroller.press('Home');
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(0);
    await scroller.press('Space');
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await scroller.press('End');
    await expect.poll(() => scroller.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(1);
    await expect(scroller).toBeFocused();
    expect(await page.locator('video').evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  }
});

for (const [width, height] of [[180, 320], [640, 160]]) test(`Look comparison registers the whole ${width}×${height} frame in a phone inspector`, async ({ page }, info) => {
  const clip = execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=2:duration=1`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ]);
  await page.setViewportSize({ width: 320, height: 844 });
  await installFixture(page);
  // Exercise the real playback URL. The packaged app correctly blocks data: video.
  await page.route('**/media/landscape.mp4', route => route.fulfill({ contentType: 'video/mp4', body: clip }));
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const media = page.locator('video');
  await expect.poll(() => media.evaluate((video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth)).toBe(width);
  await page.getByRole('button', { name: 'Compare looks' }).click();
  const panel = page.locator('.look-comparison');
  const picture = panel.locator('.look-comparison-picture');
  await expect(picture).toBeVisible();
  const frame = (await picture.locator('canvas').boundingBox())!;
  expect(frame.width / frame.height).toBeCloseTo(width / height, 2);
  expect(await picture.boundingBox()).toEqual(frame);
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await picture.evaluate((el) => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
  await expect.poll(() => picture.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    return [bounds.top + 2, bounds.bottom - 2].every((y) => el.contains(document.elementFromPoint(x, y)));
  })).toBe(true);
  await picture.screenshot({ path: info.outputPath('comparison-' + width + 'x' + height + '.png') });
});

for (const width of [320, 1440]) test(`Looks share one still and stage changes preserve the player at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: width === 320 ? 844 : 900 });
  await page.emulateMedia({ reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
  const state = await installFixture(page);
  if (width === 320) state.profile.preferences.interfaceLanguage = 'km';
  await openProject(page);
  const player = await page.locator('video').elementHandle();
  const stage = (name: string) => page.locator(`[data-stage="${name}"]`);
  await stage('appearance').click();
  const grid = page.locator('.appearance-look-grid');
  const cards = grid.getByRole('button');
  const previews = grid.locator('.appearance-look-preview');
  const backgrounds = () => previews.evaluateAll((tiles) => tiles.map(tile => getComputedStyle(tile).backgroundImage));
  await expect(cards).toHaveCount(6);
  await expect.poll(async () => (await backgrounds())[0]).toMatch(/^url\("blob:/);
  const [frame] = await backgrounds();
  expect(await backgrounds()).toEqual(Array(6).fill(frame));
  const selected = grid.locator('[aria-pressed=true]');
  await cards.first().click();
  const original = await selected.textContent();
  await cards.nth(0).focus();
  await page.keyboard.press('Tab');
  await expect(cards.nth(1)).toBeFocused();
  await expect(selected).toHaveText(original!);
  await page.keyboard.press('Enter');
  await expect(cards.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(selected.locator('svg')).toHaveCount(1);
  await seek(page, 1500);
  expect(await backgrounds()).toEqual(Array(6).fill(frame));
  expect(await grid.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await grid.screenshot({ path: info.outputPath('looks.png') });

  const rule = page.locator('.inspector-stage-rule');
  const first = await rule.elementHandle();
  await stage('review').click();
  await stage('export').click();
  await expect(page.locator('.export-workspace')).toBeVisible();
  await expect(rule).toHaveCount(1);
  expect(await first!.evaluate(el => el.isConnected)).toBe(false);
  expect(await rule.evaluate(el => getComputedStyle(el).animationName)).toBe(width === 320 ? 'none' : 'inspector-stage-in');
  if (width === 1440) await expect(rule).toHaveCSS('animation-duration', '0.18s');
  expect(await player!.evaluate(el => el === document.querySelector('video'))).toBe(true);
  expect(await page.locator('video').evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
});

test('an unreadable video frame leaves every Look available', async ({ page }) => {
  await page.addInitScript(() => {
    const read = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (...args: Parameters<typeof read>) {
      if (this.canvas.closest('.look-comparison-picture')) throw new DOMException('Unreadable frame', 'SecurityError');
      return read.apply(this, args);
    };
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (type === 'image/jpeg') throw new DOMException('Unreadable frame', 'SecurityError');
      return encode.call(this, callback, type, quality);
    };
  });
  await installFixture(page);
  await openProject(page);
  await page.locator('[data-stage=appearance]').click();
  const compare = page.getByRole('button', { name: 'Compare looks', exact: true });
  await compare.click();
  await expect(page.locator('.look-comparison figcaption')).toContainText('Video frame unavailable');
  await expect(page.locator('.look-comparison canvas')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Apply candidate' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close comparison', exact: true }).click();
  await expect(compare).toBeFocused();
  const card = page.locator('.appearance-look-card').nth(3);
  await expect(card.locator('.appearance-look-preview')).toHaveCSS('background-image', 'none');
  await card.click();
  await expect(card).toHaveAttribute('aria-pressed', 'true');
});

for (const language of ['en', 'km'] as const) {
  test('Looks stay in two rows through inspector resizing and Replay precedes advanced options: ' + language, async ({ page }, info) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const fixture = await installFixture(page);
    fixture.profile.preferences.interfaceLanguage = language;
    await openProject(page);
    await page.locator('[data-stage=appearance]').click();
    const grid = page.locator('.appearance-look-grid');
    await expect(grid.getByRole('button')).toHaveCount(6);
    await page.evaluate(() => document.fonts.ready);
    for (const width of [1440, 1403, 1402, 1280]) {
      await page.setViewportSize({ width, height: width === 1280 ? 720 : 1000 });
      const geometry = await grid.evaluate((el) => ({
        rows: new Set(Array.from(el.children, tile => tile.getBoundingClientRect().top)).size,
        overflow: el.scrollWidth - el.clientWidth,
        heights: [...el.querySelectorAll('.appearance-look-preview')].map(tile => tile.getBoundingClientRect().height),
        clipped: [...el.querySelectorAll('strong')].some(label => label.scrollWidth > label.clientWidth + 1),
      }));
      expect(geometry.rows).toBe(2);
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      // Fractional transforms during panel entry can round the two rows differently.
      expect(geometry.heights).toHaveLength(6);
      for (const height of geometry.heights) expect(height).toBeCloseTo(52, 2);
      expect(geometry.clipped).toBe(false);
      if (width === 1440) await page.locator('.workspace-inspector').screenshot({ path: info.outputPath('looks-' + language + '.png'), animations: 'disabled' });
    }
    const replay = page.locator('.appearance-replay-section .primary-effect-action');
    await expect(replay).toBeVisible();
    expect((await replay.boundingBox())!.y).toBeLessThan((await page.locator('.appearance-motion-disclosure').boundingBox())!.y);
    expect(fixture.requests.filter(entry => entry.method === 'PUT' && entry.path.endsWith('/appearance'))).toHaveLength(0);
  });
}
