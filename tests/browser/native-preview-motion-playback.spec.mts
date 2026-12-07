import { test, expect, type Page, type Request, type Response } from '@playwright/test';
import fs from 'node:fs/promises';
import { planCaptionRenderStates, type CaptionAppearance, type CaptionProject, type CaptionSegment } from '@kcs/shared';
import { safeFrontendUrl, verifyOwnedStateRoot } from './harness-config.mjs';
import { startOwnedApi, stopOwnedApi, type OwnedApi } from './owned-api-harness.mjs';
import { installBrowserNetworkGuard } from './owned-browser-routes.mjs';
import { firstCueMs, harness, motionDurationMs, observedApiEntry, prepareMotionFixture, presets, spanEndMs } from './native-preview-motion-playback-fixture.mjs';

type Sample = {
  ms: number; paused: boolean; seeking: boolean; mode: string | null; key: string | null;
  image: number | null; opacity: number; transform: string; preparing: boolean;
  focus?: { opacity: number; transform: string; sameParent: boolean; width: number; y: number };
};
type Dispatch = {
  timesMs: number[]; paint: 'resting' | 'exact'; preset: CaptionAppearance['motionPreset'];
  stream: boolean; ms: number; playing: boolean; abortedAtMs?: number; status?: number; capacity?: string | null; code?: string;
};
type Probe = { recording: boolean; samples: Sample[]; requests: Dispatch[] };
type Ink = { alpha: number; centerY: number; ms: number };
declare global { interface Window { motionPlaybackProbe: Probe; captureMotionInk: () => Ink } }

let owned: OwnedApi | undefined;
let fixture: Awaited<ReturnType<typeof prepareMotionFixture>>;
test.setTimeout(90_000);
test.beforeAll(async () => {
  fixture = await prepareMotionFixture();
  owned = await startOwnedApi(fixture.root, { entry: observedApiEntry });
});
test.afterAll(async () => {
  if (!owned) return;
  await stopOwnedApi(owned);
  await fs.rm(verifyOwnedStateRoot(fixture.root, harness), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test.beforeEach(async ({ page, context }) => {
  await installBrowserNetworkGuard(context, harness);
  owned!.assertAlive();
  // Preserve streaming and byte ranges across the same owned Vite proxy used
  // by other browser tests. Playwright's fetch/fulfill buffers the entire body.
  for (const pattern of ['**/api/video-export/*/preview*', '**/media/motion-portrait.mp4*', '**/media/motion-overflow.mp4*']) {
    await page.route(pattern, (route) => {
      owned!.assertAlive();
      return route.continue({ url: safeFrontendUrl(route.request().url(), harness) });
    });
  }
  await page.addInitScript(() => {
    localStorage.setItem('sthang:first-run-dismissed:v1', '1');
    localStorage.setItem('sthang:project-guide-seen:v1', '1');
    localStorage.setItem('kcs:profile-migrated:v1', '1');
    // Keep background job polling finite while requests pass through the
    // buffered browser guard. Preview and media use the native HTTP path.
    Object.defineProperty(window, 'EventSource', { value: undefined, configurable: true });
    const probe: Probe = { recording: false, samples: [], requests: [] };
    window.motionPlaybackProbe = probe;
    const video = () => document.querySelector('video');
    const fetchPreview = window.fetch;
    window.fetch = async function (input, init) {
      if (!/\/api\/video-export\/[^/]+\/preview(?:\?|$)/.test(String(input)) || typeof init?.body !== 'string') {
        return fetchPreview.call(this, input, init);
      }
      const body = JSON.parse(init.body);
      const media = video();
      const request: Dispatch = {
        timesMs: body.timesMs, paint: body.paint ?? 'exact', preset: body.appearance.motionPreset,
        stream: new Headers(init.headers).get('accept')?.includes('application/x-ndjson') ?? false,
        ms: (media?.currentTime ?? 0) * 1000, playing: !!media && !media.paused && !media.seeking,
      };
      probe.requests.push(request);
      init.signal?.addEventListener('abort', () => { request.abortedAtMs = (video()?.currentTime ?? 0) * 1000; }, { once: true });
      const response = await fetchPreview.call(this, input, init);
      request.status = response.status;
      request.capacity = response.headers.get('X-Studio-Preview-Stream');
      if (!response.ok) void response.clone().json().then(({ code }) => {
        if (typeof code === 'string' && /^CAPTION_[A-Z_]+$/.test(code)) request.code = code;
      }, () => {});
      return response;
    };
    const imageIds = new Map<string, number>();
    window.captureMotionInk = () => {
      const surface = document.querySelector('.native-caption-surface');
      const image = surface?.querySelector('img');
      if (!surface || !image?.naturalWidth) throw new Error('The current caption is missing its decoded image.');
      const canvas = document.createElement('canvas');
      canvas.width = 135;
      canvas.height = 240;
      const ctx = canvas.getContext('2d')!;
      const frame = surface.getBoundingClientRect();
      const ink = image.getBoundingClientRect();
      ctx.globalAlpha = Number(getComputedStyle(image).opacity);
      ctx.drawImage(image, (ink.x - frame.x) * canvas.width / frame.width, (ink.y - frame.y) * canvas.height / frame.height,
        ink.width * canvas.width / frame.width, ink.height * canvas.height / frame.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let alpha = 0;
      let weightedY = 0;
      for (let i = 3; i < data.length; i += 4) {
        alpha += data[i];
        weightedY += data[i] * Math.floor(i / (4 * canvas.width));
      }
      return { alpha, centerY: weightedY / alpha, ms: video()!.currentTime * 1000 };
    };
    const sample = () => {
      const media = video();
      if (probe.recording && media) {
        const surface = document.querySelector('.native-caption-surface');
        const image = surface?.querySelector('img');
        const src = image?.complete && image.naturalWidth ? image.src : '';
        const focus = surface?.querySelector('.native-caption-focus');
        const corner = focus?.querySelector('.review-focus-corner');
        let focusOpacity = 1;
        for (let element = corner; element && element !== surface; element = element.parentElement) {
          focusOpacity *= Number(getComputedStyle(element).opacity);
        }
        if (src && !imageIds.has(src)) imageIds.set(src, imageIds.size + 1);
        probe.samples.push({
          ms: media.currentTime * 1000, paused: media.paused, seeking: media.seeking,
          mode: surface?.getAttribute('data-preview-mode') ?? null, key: surface?.getAttribute('data-paint-key') ?? null,
          image: imageIds.get(src) ?? null, opacity: image ? Number(getComputedStyle(image).opacity) : 0,
          transform: image?.parentElement ? getComputedStyle(image.parentElement).transform : 'none',
          preparing: !!document.querySelector('.native-preview-status:not(.error)'),
          ...(focus && corner ? { focus: { opacity: focusOpacity, y: focus.getBoundingClientRect().y,
            width: focus.getBoundingClientRect().width, sameParent: focus.parentElement === image?.parentElement,
            transform: getComputedStyle(focus.parentElement!).transform } } : {}),
        });
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
});
const video = (page: Page) => page.locator('.media-stage video');
const surface = (page: Page) => page.locator('.native-caption-surface');
const image = (page: Page) => page.locator('.native-caption-image');
const stage = (page: Page, name: string) => page.locator('.stage-rail')
  .getByRole('button', { name: new RegExp(`^${name}\\b`) });

async function open(page: Page, id: string): Promise<CaptionProject> {
  await page.goto('/');
  await page.getByRole('button', { name: new RegExp(`^Motion playback ${id}(?:[,\\s]|$)`) }).click();
  await expect(video(page)).toBeVisible();
  const dimensions = id.startsWith('overflow-') ? [360, 640] : [1080, 1920];
  await expect.poll(() => video(page).evaluate((element: HTMLVideoElement) => [element.videoWidth, element.videoHeight])).toEqual(dimensions);
  return fixture.projects.find((project) => project.id === id)!;
}

function startRecording(page: Page) {
  return page.evaluate(() => { window.motionPlaybackProbe.recording = true; window.motionPlaybackProbe.samples.length = 0; });
}

async function seek(page: Page, ms: number) {
  await video(page).evaluate((element: HTMLVideoElement, time) => {
    element.pause();
    element.currentTime = time / 1000;
  }, ms);
  await page.waitForFunction((time) => {
    const element = document.querySelector('video');
    return element && !element.seeking && Math.abs(element.currentTime * 1000 - time) < 1;
  }, ms);
}

async function openMotion(page: Page) {
  await stage(page, 'Appearance').click();
  const disclosure = page.locator('.appearance-motion-disclosure');
  if (await disclosure.getAttribute('open') === null) await disclosure.locator('summary').click();
}

const motionChoice = (page: Page, name: string) => page.getByRole('group', { name: 'Caption motion' })
  .getByRole('button', { name, exact: true });

async function rasterCount() {
  const api = owned!;
  api.assertAlive();
  return await new Promise<number>((resolve, reject) => {
    const listener = (message: { streamedRenders?: number }) => {
      clearTimeout(timer);
      if (typeof message.streamedRenders === 'number') resolve(message.streamedRenders);
      else reject(new Error('Invalid native raster count.'));
    };
    const timer = setTimeout(() => {
      api.child.off('message', listener);
      reject(new Error('Owned API did not report its native raster count.'));
    }, 3000);
    api.child.once('message', listener);
    api.child.send('motion-preview-raster-count');
  });
}

async function beginSlowPlayback(page: Page) {
  await video(page).evaluate(async (element: HTMLVideoElement) => {
    element.playbackRate = 0.25;
    await element.play();
  });
}

async function reviewOptions(page: Page) {
  await stage(page, 'Review').click();
  await page.getByText('More review options', { exact: true }).click();
  return page.getByLabel('Review focus', { exact: true });
}

function restingReply(page: Page, preset: CaptionAppearance['motionPreset'], time: number) {
  return page.waitForResponse((response) => {
    if (!/\/api\/video-export\/[^/]+\/preview(?:\?|$)/.test(response.url())) return false;
    const body = response.request().postDataJSON();
    return body?.paint === 'resting' && body.appearance.motionPreset === preset && body.timesMs.includes(time);
  }, { timeout: 12_000 });
}

async function readRestingFrame(response: Response, time: number) {
  expect(response.status()).toBe(200);
  expect(response.headers()['x-studio-preview-stream']).toBe('16');
  expect(response.headers()['content-type']).toContain('application/x-ndjson');
  const rows = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
  expect(rows.at(-1)?.type).toBe('done');
  const frame = rows.find((row) => row.type === 'frame' && row.atMs === time);
  expect(Boolean(frame?.png && frame.bounds)).toBe(true);
  return frame;
}

function observeNetworkAborts(page: Page) {
  const streams = new Map<string, Request[]>();
  page.on('request', (request) => {
    if (!/\/api\/video-export\/[^/]+\/preview(?:\?|$)/.test(request.url())
        || !request.headers().accept?.includes('application/x-ndjson')) return;
    const { paint = 'exact', timesMs } = request.postDataJSON();
    const key = JSON.stringify([paint, timesMs]);
    const entries = streams.get(key) ?? [];
    entries.push(request);
    streams.set(key, entries);
  });
  return (dispatches: Dispatch[]) => {
    const next = new Map<string, number>();
    return dispatches.filter((dispatch) => {
      if (!dispatch.stream) return false;
      const key = JSON.stringify([dispatch.paint, dispatch.timesMs]);
      const index = next.get(key) ?? 0;
      next.set(key, index + 1);
      return streams.get(key)?.[index]?.failure()?.errorText.includes('ABORTED');
    });
  };
}

function bannerOccurrences(samples: Sample[]) {
  return samples.filter((sample, index) => sample.preparing && !samples[index - 1]?.preparing).length;
}

function inEntrance(captions: CaptionSegment[], ms: number) {
  return captions.some((cue) => ms >= cue.startMs + 25 && ms < cue.startMs + motionDurationMs - 25);
}

for (const preset of presets) {
  test(`${preset} steady portrait playback uses bounded caption paints`, async ({ page }, info) => {
    const networkAborts = observeNetworkAborts(page);
    const project = await open(page, preset);
    // Negotiate the stream on a paused frame, then measure uninterrupted
    // playback. Cold font discovery and FFprobe can outlast the first word.
    await seek(page, firstCueMs);
    await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact', { timeout: 20_000 });
    await expect.poll(() => page.evaluate(() => window.motionPlaybackProbe.requests.some(({ capacity }) => capacity === '16'))).toBe(true);
    await startRecording(page);
    await video(page).evaluate((element: HTMLVideoElement) => element.play());
    await page.waitForFunction(() => document.querySelector('video')?.ended, undefined, { timeout: 20_000 });
    owned!.assertAlive();
    const { samples, requests } = await page.evaluate(() => window.motionPlaybackProbe);
    const steady = samples.filter((sample) => !sample.paused && !sample.seeking && sample.ms >= firstCueMs && sample.ms < spanEndMs);
    const steadyRequests = requests.filter((request) => request.playing && request.ms < spanEndMs);
    const steadyAborts = networkAborts(requests).filter((request) => request.playing && request.ms < spanEndMs);
    const banners = bannerOccurrences(steady);
    const resting = steadyRequests.filter((request) => request.paint === 'resting').flatMap((request) => request.timesMs);
    const exact = steadyRequests.filter((request) => request.paint === 'exact').flatMap((request) => request.timesMs);
    const nonePlan = planCaptionRenderStates(project.captions, true).filter((state) => state.key);
    const motionPlan = planCaptionRenderStates(project.captions, true, project.captionAppearance!);
    const overlaps = motionPlan.filter((state) => state.key.includes(','));
    const probe = { preset, exactCount: exact.length, restingCount: resting.length, abortedStreams: steadyAborts.length,
      banners, requests: requests.map(({ ms, playing, stream, paint, timesMs, status, capacity, abortedAtMs, code }) =>
        ({ ms: Math.round(ms), playing, stream, paint, timesMs, status, capacity, abortedAtMs, code })) };
    const report = info.outputPath('motion-playback-counts.json');
    await fs.mkdir(info.outputDir, { recursive: true });
    await fs.writeFile(report, JSON.stringify(probe, null, 2));
    await info.attach('motion-playback-counts', { path: report, contentType: 'application/json' });
    console.log('Motion playback counts', JSON.stringify({ preset, exact: exact.length, resting: resting.length,
      streams: steadyRequests.filter((request) => request.stream).length, abortedStreams: steadyAborts.length, banners,
      responseErrors: [...new Set(requests.filter((request) => request.status !== undefined && request.status >= 400).map((request) => request.code ?? request.status))] }));

    expect(steady.length, 'sample the playing source clock through the full fixture').toBeGreaterThan(100);
    expect(steadyRequests.some((request) => request.stream && request.capacity === '16'), 'negotiate and use native NDJSON').toBe(true);
    expect(steadyRequests.every((request) => request.timesMs.length <= 16)).toBe(true);
    if (preset === 'none') {
      expect(resting).toHaveLength(0);
      expect(exact).toHaveLength(32); // b46a792, with the same paused warmup and playback span.
      expect(exact).toHaveLength(new Set(exact).size);
      // The initial seek may restart paused lookahead. The steady session must
      // ask once per destination, and together the requests cover the same
      // base-plan paint destinations as the original Motion None path.
      expect([...new Set(requests.flatMap((request) => request.timesMs))].sort((a, b) => a - b))
        .toEqual(nonePlan.map((state) => state.atMs));
      return;
    }
    // Measured on b46a792 with this fixture: Motion None shows 1 preparing banner
    // and 5-25 stream cancellations (stream retention), Motion 2-4 banners and
    // 22-23 cancellations. Cancellations do not separate the cases, so they are
    // reported above only; banners must not exceed the Motion None level.
    expect.soft(banners).toBeLessThanOrEqual(1);
    expect.soft(resting.length).toBeGreaterThan(0);
    // Motion None requested all of these destinations over this span. Count
    // its paused prefetch here too, since the resting session can start cold.
    expect.soft(resting.length).toBeLessThanOrEqual(nonePlan.length);
    expect.soft(resting.filter((time) => !nonePlan.some((state) => state.atMs === time)).length, 'Motion None sampling times').toBe(0);
    expect.soft(exact.filter((time) => !overlaps.some((state) => state.atMs === time)).length, 'exact samples outside overlaps').toBe(0);
    expect.soft(steadyRequests.every((request) => request.preset === preset)).toBe(true);
    const singleCueRamp = steady.filter((sample) => inEntrance(project.captions, sample.ms)
      && project.captions.filter((cue) => cue.startMs <= sample.ms && sample.ms < cue.endMs).length === 1);
    expect.soft(singleCueRamp.some((sample) => sample.mode === 'composited' && sample.opacity > 0 && sample.opacity < 1)).toBe(true);
    const independent = overlaps.filter((state) => state.cueOpacities?.[0]?.opacity !== state.cueOpacities?.[1]?.opacity);
    expect.soft(independent.some((state) => steady.some((sample) => sample.ms >= state.atMs && sample.ms < state.endMs
      && sample.mode === 'exact' && sample.key === state.paintKey && sample.image !== null))).toBe(true);
  });
}

for (const preset of presets.slice(1)) {
  test(`${preset} pauses mid-ramp on exact pixels and resumes without a visual jump`, async ({ page }) => {
    const project = await open(page, preset);
    const cue = project.captions[3];
    const target = cue.startMs + motionDurationMs / 2;
    await seek(page, firstCueMs);
    await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
    await startRecording(page);
    const before = await video(page).evaluate(async (element: HTMLVideoElement, time) => {
      await element.play();
      return await new Promise<Ink & { mode: string | null }>((resolve, reject) => {
        const sample = () => {
          if (element.ended) { reject(new Error('Playback did not reach the entrance.')); return; }
          if (element.currentTime * 1000 < time) { requestAnimationFrame(sample); return; }
          const mode = document.querySelector('.native-caption-surface')?.getAttribute('data-preview-mode') ?? null;
          try { resolve({ ...window.captureMotionInk(), mode }); } catch (error) { reject(error); }
          finally { element.pause(); }
        };
        requestAnimationFrame(sample);
      });
    }, target);
    expect(before.mode).toBe('composited');
    expect(before.ms).toBeLessThan(cue.startMs + motionDurationMs);
    await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
    const paused = await page.evaluate(() => window.captureMotionInk());
    const resumed = await video(page).evaluate(async (element: HTMLVideoElement) => {
      await element.play();
      return await new Promise<Ink>((resolve, reject) => requestAnimationFrame(() => {
        try { resolve(window.captureMotionInk()); } catch (error) { reject(error); }
      }));
    });
    await video(page).evaluate((element: HTMLVideoElement) => element.pause());
    const samples = await page.evaluate(() => window.motionPlaybackProbe.samples);
    const transition = samples.filter((sample) => sample.ms >= before.ms && sample.ms <= resumed.ms);
    expect(transition.length).toBeGreaterThan(0);
    expect(transition.every((sample) => sample.image !== null)).toBe(true);
    expect(resumed.ms - paused.ms).toBeLessThanOrEqual(1000 / 30);

    await seek(page, cue.startMs + motionDurationMs + 20);
    await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
    const settled = await page.evaluate(() => window.captureMotionInk());
    expect(settled.alpha).toBeGreaterThan(0);
    // At 30 fps, the planner can cross four of its 15 opacity steps in one
    // frame. Read projected alpha and position so the exact PNG participates.
    const opacityStep = Math.ceil(15 * (1000 / 30) / motionDurationMs) / 15;
    const positionStep = 12 * 240 / 1080 * opacityStep;
    for (const [previous, next] of [[before, paused], [paused, resumed]]) {
      expect(Math.abs(previous.alpha - next.alpha) / settled.alpha).toBeLessThanOrEqual(opacityStep);
      expect(Math.abs(previous.centerY - next.centerY)).toBeLessThanOrEqual(1 + positionStep);
    }
  });

  test(`${preset} Replay uses exact opening pixels then composites the moving tail`, async ({ page }) => {
    const project = await open(page, preset);
    const cue = project.captions[0];
    await openMotion(page);
    await startRecording(page);
    await page.getByRole('button', { name: 'Replay effect', exact: true }).click();
    await page.waitForFunction((time) => {
      const media = document.querySelector('video');
      return media?.paused && media.currentTime * 1000 >= time;
    }, cue.endMs, { timeout: 30_000 });
    const samples = (await page.evaluate(() => window.motionPlaybackProbe.samples))
      .filter((sample) => !sample.paused && !sample.seeking && sample.ms >= cue.startMs && sample.ms < cue.endMs);
    const opening = samples.filter((sample) => sample.ms < cue.startMs + motionDurationMs && sample.mode === 'exact');
    const tail = samples.filter((sample) => sample.ms >= cue.endMs - motionDurationMs && sample.mode === 'composited');
    expect(new Set(opening.map((sample) => sample.image).filter(Boolean)).size).toBeGreaterThan(1);
    expect(opening.every((sample) => sample.opacity === 1 && sample.transform === 'none')).toBe(true);
    expect(samples.every((sample) => sample.image !== null)).toBe(true);
    expect(new Set(tail.map((sample) => sample.opacity)).size).toBeGreaterThan(2);
    expect(tail.at(-1)!.opacity).toBeLessThan(tail[0].opacity);
  });
}

for (const [id, preset] of [['review', 'rise'], ['review-pop', 'soft-pop']] as const) {
  test(`${preset} Review brackets follow the motion at full opacity`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, id);
    const focusMode = await reviewOptions(page);
    await focusMode.selectOption('brackets');
    await expect(focusMode).toHaveValue('brackets');
    await seek(page, firstCueMs - 100);
    await expect(page.locator('.native-caption-focus')).toHaveCount(0);
    await startRecording(page);
    await beginSlowPlayback(page);
    await page.waitForFunction((time) => document.querySelector('video')!.currentTime * 1000 > time, firstCueMs + motionDurationMs + 100);
    const samples = await page.evaluate(() => window.motionPlaybackProbe.samples);
    const frames = samples.filter((sample) => sample.mode === 'composited' && sample.focus && !sample.paused);
    const transparent = frames.find((sample) => sample.opacity === 0 && sample.ms >= firstCueMs);
    const settled = frames.find((sample) => sample.ms > firstCueMs + motionDurationMs && sample.opacity === 1);
    expect(transparent?.focus?.opacity).toBe(1);
    expect(transparent?.focus?.sameParent).toBe(true);
    expect(transparent?.focus?.transform).not.toBe('none');
    expect(settled?.focus?.opacity).toBe(1);
    if (preset === 'rise') expect(transparent!.focus!.y).toBeGreaterThan(settled!.focus!.y + 1);
    else expect(transparent!.focus!.width).toBeLessThan(settled!.focus!.width - 1);
  });
}

test('text and Review focus changes replace pixels and bounds while Motion plays', async ({ page }) => {
  await open(page, 'review');
  const focusMode = await reviewOptions(page);
  await focusMode.selectOption('brackets');
  await focusMode.blur();
  await page.keyboard.press('e');
  const field = page.getByRole('textbox', { name: 'Caption 1 text', exact: true });
  await expect(field).toBeFocused();
  await seek(page, firstCueMs + 200);
  await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
  await beginSlowPlayback(page);
  const focus = page.locator('.native-caption-focus');
  await expect(focus).toBeVisible();
  const beforeWidth = (await focus.boundingBox())!.width;
  const before = await image(page).getAttribute('src');
  const edited = 'ខ្មែរ';
  await field.fill(edited);
  await expect(image(page)).toHaveAttribute('alt', edited);
  await expect.poll(async () => (await image(page).getAttribute('src')) !== before).toBe(true);
  await expect.poll(async () => (await focus.boundingBox())?.width ?? Infinity).toBeLessThan(beforeWidth * 0.8);
  const editedFrame = await image(page).getAttribute('src');
  await focusMode.selectOption('off');
  await expect(focus).toHaveCount(0);
  await focusMode.selectOption('brackets');
  await expect(focus).toBeVisible();
  expect((await focus.boundingBox())!.width).toBeLessThan(beforeWidth * 0.8);
  expect(await image(page).getAttribute('alt')).toBe(edited);
  expect((await image(page).getAttribute('src')) === editedFrame).toBe(true);
  expect(await video(page).evaluate((element: HTMLVideoElement) => !element.paused && element.currentTime < 2.5)).toBe(true);
});

test('changing Fade to Rise revalidates the visible resting image without rerendering it', async ({ page }) => {
  const project = await open(page, 'cache');
  const restingTime = project.captions[0].wordTiming!.words.at(-1)!.endMs;
  if (restingTime === null) throw new Error('The cache fixture must have a measured final word boundary.');
  await openMotion(page);
  await seek(page, restingTime + 100);
  await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
  const fadeReply = restingReply(page, 'fade', restingTime);
  await beginSlowPlayback(page);
  const fade = await readRestingFrame(await fadeReply, restingTime);
  const before = await rasterCount();
  expect(before).toBeGreaterThan(0);
  const riseReply = restingReply(page, 'rise', restingTime);
  await motionChoice(page, 'Rise').click();
  const rise = await readRestingFrame(await riseReply, restingTime);
  expect(rise.png === fade.png).toBe(true);
  expect(rise.bounds).toEqual(fade.bounds);
  expect(await rasterCount()).toBe(before);
  expect(await video(page).evaluate((element: HTMLVideoElement) => !element.paused && element.currentTime < 2.5)).toBe(true);
});

for (const start of ['rise', 'fade'] as const) {
  test(`Rise overflow is visible during playback after ${start === 'fade' ? 'warming Fade' : 'a cold open'}`, async ({ page }) => {
    await open(page, `overflow-${start}`);
    if (start === 'fade') {
      await openMotion(page);
      await seek(page, firstCueMs + 300);
      await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
      const fadeReply = restingReply(page, 'fade', firstCueMs);
      await beginSlowPlayback(page);
      await readRestingFrame(await fadeReply, firstCueMs);
      await expect(image(page)).toBeVisible();
      await motionChoice(page, 'Rise').click();
    } else {
      await beginSlowPlayback(page);
    }
    const status = page.locator('.native-preview-status.error');
    await expect(status).toContainText(/extends outside the (video|frame)/i);
    await expect(image(page)).toHaveCount(0);
    expect(await page.evaluate(() => window.motionPlaybackProbe.requests.some((request) =>
      request.preset === 'rise' && request.code === 'CAPTION_OVERFLOW'))).toBe(true);
    expect(await video(page).evaluate((element: HTMLVideoElement) => !element.paused && element.currentTime < 3.5)).toBe(true);
  });
}
