import type { Page, Request } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import fs from 'node:fs/promises';
import { planCaptionRenderStates, resolveCaptionMotionGeometry, type CaptionAppearance, type CaptionProject, type CaptionSegment } from '@kcs/shared';
import { safeFrontendUrl, verifyOwnedStateRoot } from './harness-config.mjs';
import { startOwnedApi, stopOwnedApi, type OwnedApi } from './owned-api-harness.mjs';
import { fetchOwnedRoute, installBrowserNetworkGuard } from './owned-browser-routes.mjs';
import { firstCueMs, harness, motionDurationMs, observedApiEntry, prepareMotionFixture, presets, spanEndMs } from './native-preview-motion-playback-fixture.mjs';

type Sample = {
  ms: number; wallMs: number; paused: boolean; seeking: boolean; mode: string | null; key: string | null;
  image: number | null; opacity: number; transform: string; preparing: boolean;
  focus?: { opacity: number; transform: string; sameParent: boolean; width: number; y: number };
};
type Dispatch = {
  timesMs: number[]; paint: 'resting' | 'exact'; preset: CaptionAppearance['motionPreset'];
  stream: boolean; ms: number; wallMs: number; playing: boolean; headersAfterMs?: number;
  abortedAtMs?: number; status?: number; capacity?: string | null; code?: string;
};
type RestingReply = { status: number; capacity: string | null; contentType: string | null; text: string };
type RestingWatch = { preset: CaptionAppearance['motionPreset']; time: number; reply?: Promise<RestingReply | null> };
type Probe = { recording: boolean; samples: Sample[]; requests: Dispatch[]; restingWatches: RestingWatch[] };
type InkPixels = { alpha: number; centerY: number; nonZeroPixels: number };
type Ink = InkPixels & { ms: number; mode: string | null; key: string | null };
type MotionProjection = { scale: number; anchorX: number; anchorY: number; risePixels: number };
declare global {
  interface Window {
    motionPlaybackProbe: Probe;
    motionInitialRestingWatch?: Pick<RestingWatch, 'preset' | 'time'>;
    captureMotionInk: () => Ink;
    projectRestingInk: (geometry: MotionProjection, opacity: number) => InkPixels;
  }
}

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
    const probe: Probe = { recording: false, samples: [], requests: [], restingWatches: [] };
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
        ms: (media?.currentTime ?? 0) * 1000, wallMs: performance.now(), playing: !!media && !media.paused && !media.seeking,
      };
      probe.requests.push(request);
      init.signal?.addEventListener('abort', () => { request.abortedAtMs = (video()?.currentTime ?? 0) * 1000; }, { once: true });
      const response = await fetchPreview.call(this, input, init);
      request.status = response.status;
      request.headersAfterMs = performance.now() - request.wallMs;
      request.capacity = response.headers.get('X-Studio-Preview-Stream');
      if (window.motionInitialRestingWatch) {
        probe.restingWatches.push(window.motionInitialRestingWatch);
        delete window.motionInitialRestingWatch;
      }
      const watch = request.paint === 'resting' && probe.restingWatches.find(({ preset, time, reply }) =>
        !reply && request.preset === preset && request.timesMs.includes(time));
      if (watch) {
        // Intercepted NDJSON bodies can be unavailable to DevTools even when
        // the in-page fetch read completes. Observe the actual browser stream.
        watch.reply = response.clone().text().then((text) => ({
          status: response.status, capacity: request.capacity ?? null,
          contentType: response.headers.get('Content-Type'), text,
        }), () => null);
      }
      if (!response.ok) void response.clone().json().then(({ code }) => {
        if (typeof code === 'string' && /^CAPTION_[A-Z_]+$/.test(code)) request.code = code;
      }, () => {});
      return response;
    };
    const imageIds = new Map<string, number>();
    const inkWidth = 135;
    const inkHeight = 240;
    const measureInk = (draw: (ctx: CanvasRenderingContext2D) => void): InkPixels => {
      const canvas = document.createElement('canvas');
      canvas.width = inkWidth;
      canvas.height = inkHeight;
      const ctx = canvas.getContext('2d')!;
      draw(ctx);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let alpha = 0;
      let weightedY = 0;
      let nonZeroPixels = 0;
      for (let i = 3; i < data.length; i += 4) {
        alpha += data[i];
        weightedY += data[i] * Math.floor(i / (4 * canvas.width));
        if (data[i]) nonZeroPixels++;
      }
      return { alpha, centerY: weightedY / alpha, nonZeroPixels };
    };
    window.captureMotionInk = () => {
      const ms = video()!.currentTime * 1000;
      const surface = document.querySelector('.native-caption-surface');
      const image = surface?.querySelector('img');
      if (!surface || !image?.naturalWidth) throw new Error('The current caption is missing its decoded image.');
      const mode = surface.getAttribute('data-preview-mode');
      const key = surface.getAttribute('data-paint-key');
      const frame = surface.getBoundingClientRect();
      const pixels = measureInk((ctx) => {
        for (const layer of surface.querySelectorAll('img')) {
          if (!layer.complete || !layer.naturalWidth) continue;
          const ink = layer.getBoundingClientRect();
          const style = getComputedStyle(layer);
          ctx.globalAlpha = Number(style.opacity);
          ctx.globalCompositeOperation = style.mixBlendMode === 'plus-lighter' ? 'lighter' : 'source-over';
          ctx.drawImage(layer, (ink.x - frame.x) * inkWidth / frame.width, (ink.y - frame.y) * inkHeight / frame.height,
            ink.width * inkWidth / frame.width, ink.height * inkHeight / frame.height);
        }
      });
      return { ...pixels, ms, mode, key };
    };
    window.projectRestingInk = ({ scale, anchorX, anchorY, risePixels }, opacity) => {
      // Draw the decoded resting PNG with the planner's geometry and opacity
      // in measurement-canvas coordinates.
      const image = document.querySelector<HTMLImageElement>('.native-caption-surface[data-preview-mode="composited"] img')!;
      const x = anchorX * (1 - scale) * inkWidth / image.naturalWidth;
      const y = (anchorY * (1 - scale) + risePixels) * inkHeight / image.naturalHeight;
      return measureInk((ctx) => {
        ctx.globalAlpha = opacity;
        ctx.drawImage(image, x, y, inkWidth * scale, inkHeight * scale);
      });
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
          ms: media.currentTime * 1000, wallMs: performance.now(), paused: media.paused, seeking: media.seeking,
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
  await page.getByRole('button', { name: 'All projects', exact: true }).click();
  await page.getByRole('button', { name: `Open Motion playback ${id}`, exact: true }).click();
  await expect(video(page)).toBeVisible();
  const dimensions = (id.startsWith('overflow-') || id === 'long-replay') ? [360, 640] : [1080, 1920];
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

async function beginSlowPlayback(page: Page, rate = 0.25) {
  await video(page).evaluate(async (element: HTMLVideoElement, playbackRate) => {
    element.playbackRate = playbackRate;
    await element.play();
  }, rate);
}

async function reviewOptions(page: Page) {
  await stage(page, 'Review').click();
  await page.getByText('More review options', { exact: true }).click();
  return page.getByLabel('Review focus', { exact: true });
}

async function watchRestingReply(page: Page, preset: CaptionAppearance['motionPreset'], time: number) {
  await page.evaluate((target) => { window.motionPlaybackProbe.restingWatches.push(target); }, { preset, time });
}

async function readRestingFrame(page: Page, preset: CaptionAppearance['motionPreset'], time: number, allowJson = false) {
  await page.waitForFunction(({ preset, time }) => window.motionPlaybackProbe.restingWatches
    .some((watch) => watch.preset === preset && watch.time === time && watch.reply), { preset, time }, { timeout: 12_000 });
  const reply = await page.evaluate(({ preset, time }) => window.motionPlaybackProbe.restingWatches
    .find((watch) => watch.preset === preset && watch.time === time)!.reply, { preset, time });
  if (!reply) throw new Error('The observed resting preview stream did not finish.');
  expect(reply.status).toBe(200);
  expect(reply.capacity).toBe('16');
  if (allowJson && reply.contentType?.includes('application/json')) {
    const frame = JSON.parse(reply.text).frames?.find((row: { atMs: number }) => row.atMs === time);
    expect(Boolean(frame?.png && frame.bounds)).toBe(true);
    return frame;
  }
  expect(reply.contentType).toContain('application/x-ndjson');
  const rows = reply.text.trim().split('\n').map((line) => JSON.parse(line));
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
    const bannerTimesMs = steady.filter((sample, index) => sample.preparing && !steady[index - 1]?.preparing)
      .map((sample) => Math.round(sample.ms));
    const banners = bannerTimesMs.length;
    const resting = steadyRequests.filter((request) => request.paint === 'resting').flatMap((request) => request.timesMs);
    const exact = steadyRequests.filter((request) => request.paint === 'exact').flatMap((request) => request.timesMs);
    const nonePlan = planCaptionRenderStates(project.captions, true).filter((state) => state.key);
    const motionPlan = planCaptionRenderStates(project.captions, true, project.captionAppearance!);
    const overlaps = motionPlan.filter((state) => state.key.includes(','));
    const firstRestingFrame = steady.find((sample) => sample.mode === 'composited' && sample.image !== null);
    const firstPlayingRequest = steadyRequests[0];
    const firstOverlapRequest = steadyRequests.find((request) => request.paint === 'exact' && request.timesMs.includes(overlaps[0]?.atMs));
    const timings = {
      firstRestingDisplayFromPlayingRequestMs: firstRestingFrame && firstPlayingRequest
        ? Math.round(firstRestingFrame.wallMs - firstPlayingRequest.wallMs) : null,
      firstOverlapRequestLeadMs: firstOverlapRequest ? Math.round(overlaps[0].atMs - firstOverlapRequest.ms) : null,
    };
    const probe = { preset, exactCount: exact.length, restingCount: resting.length, abortedStreams: steadyAborts.length,
      banners, bannerTimesMs, timings, requests: requests.map(({ ms, playing, stream, paint, timesMs, status, capacity, abortedAtMs, code, headersAfterMs }) =>
        ({ ms: Math.round(ms), playing, stream, paint, timesMs, status, capacity, abortedAtMs, code, headersAfterMs })) };
    const report = info.outputPath('motion-playback-counts.json');
    await fs.mkdir(info.outputDir, { recursive: true });
    await fs.writeFile(report, JSON.stringify(probe, null, 2));
    await info.attach('motion-playback-counts', { path: report, contentType: 'application/json' });
    console.log('Motion playback counts', JSON.stringify({ preset, exact: exact.length, resting: resting.length,
      streams: steadyRequests.filter((request) => request.stream).length, abortedStreams: steadyAborts.length, banners, ...timings,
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
    // Overlap opacity steps (~10 ms) are shorter than a 30 fps video frame, so
    // the displayed paint can trail the probe's clock by one state.
    const independentKeys = new Set(independent.map((state) => state.paintKey));
    expect.soft(steady.some((sample) => sample.mode === 'exact' && sample.key !== null && independentKeys.has(sample.key)
      && sample.image !== null)).toBe(true);
  });
}

for (const preset of presets.slice(1)) {
  test(`${preset} pauses mid-ramp on exact pixels and resumes without a visual jump`, async ({ page }) => {
    const project = await open(page, preset);
    const cue = project.captions[3];
    const target = cue.startMs + motionDurationMs / 2;
    const appearance = project.captionAppearance!;
    const timeline = planCaptionRenderStates(project.captions, true, appearance);
    const entrance = timeline.filter((state) => state.atMs >= target && state.atMs < cue.startMs + motionDurationMs);
    await seek(page, firstCueMs);
    await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
    await startRecording(page);
    const before = await video(page).evaluate(async (element: HTMLVideoElement, { time, entrance }) => {
      element.playbackRate = 0.5;
      await element.play();
      return await new Promise<Ink>((resolve, reject) => {
        const sample = () => {
          if (element.ended) { reject(new Error('Playback did not reach the entrance.')); return; }
          const ms = element.currentTime * 1000;
          if (ms < time) { requestAnimationFrame(sample); return; }
          const overlay = document.querySelector('.native-caption-surface');
          const phase = entrance.find((state) => ms >= state.atMs && ms < state.endMs);
          if (phase && overlay?.getAttribute('data-paint-key') !== phase.paintKey) { requestAnimationFrame(sample); return; }
          // Pause in this callback before the canvas read can advance the clock.
          // The pause event that replaces the composited paint runs afterwards.
          element.pause();
          try { resolve(window.captureMotionInk()); } catch (error) { reject(error); }
        };
        requestAnimationFrame(sample);
      });
    }, { time: target, entrance });
    expect(before.mode).toBe('composited');
    expect(before.ms).toBeLessThan(cue.startMs + motionDurationMs);
    await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
    const paused = await page.evaluate(() => window.captureMotionInk());
    const steps = timeline.filter((state) => state.atMs >= cue.startMs && state.atMs < cue.endMs).map((state) => ({
      key: state.paintKey ?? state.key, atMs: state.atMs, endMs: state.endMs,
      geometry: resolveCaptionMotionGeometry(appearance, 1080, 1920, state), opacity: state.cueOpacities?.[0]?.opacity ?? 1,
    }));
    const { resumed, projected, exactFrames, rampFrames, stepIndex } = await video(page).evaluate(async (element: HTMLVideoElement, args) => {
      // Keep the initial real pause probe, then advance every planned step so
      // a 30 fps source frame cannot skip the first paint after the exact one.
      let clock = element.currentTime;
      Object.defineProperty(element, 'currentTime', { configurable: true, get: () => clock });
      const start = args.steps.findIndex((step) => step.key === args.pausedKey);
      if (start < 0) throw new Error('The paused paint is outside the planned ramp.');
      let nextIndex = start;
      element.playbackRate = 1;
      await element.play();
      const exactFrames: Ink[] = [];
      const rampFrames: Ink[] = [];
      type Resumed = { resumed: Ink; projected: InkPixels; exactFrames: Ink[]; rampFrames: Ink[]; stepIndex: number };
      let composited: Resumed | undefined;
      const result = await new Promise<Resumed>((resolve, reject) => {
        const sample = () => {
          try {
            if (element.ended || element.currentTime * 1000 >= args.endMs) throw new Error('Playback reached the cue end before compositing resumed.');
            const image = document.querySelector<HTMLImageElement>('.native-caption-surface img');
            if (image?.naturalWidth) {
              const resumed = window.captureMotionInk();
              if (resumed.mode === 'exact' && resumed.key === args.pausedKey) exactFrames.push(resumed);
              const stepIndex = args.steps.findIndex((step) => step.key === resumed.key);
              const step = args.steps[stepIndex];
              if (step && !rampFrames.some(({ key }) => key === resumed.key) && !rampFrames.some(({ key }) => args.steps.find((item) => item.key === key)?.opacity === 1)) rampFrames.push(resumed);
              if (!composited && resumed.mode === 'composited') {
                if (!step) throw new Error(`Unknown composited paint key: ${resumed.key}`);
                composited = { resumed, projected: window.projectRestingInk(step.geometry, step.opacity), exactFrames, rampFrames, stepIndex };
              }
              if (composited && step?.opacity === 1) {
                resolve(composited);
                return;
              }
              if (stepIndex === nextIndex) {
                const next = args.steps[++nextIndex];
                if (!next) throw new Error('Playback reached the cue end before compositing resumed.');
                clock = (next.atMs + 1) / 1000;
                element.dispatchEvent(new Event('timeupdate'));
              }
            }
            requestAnimationFrame(sample);
          } catch (error) { reject(error); }
        };
        requestAnimationFrame(sample);
      });
      element.pause();
      Reflect.deleteProperty(element, 'currentTime');
      return result;
    }, { endMs: cue.endMs, pausedKey: paused.key, steps });
    await video(page).evaluate((element: HTMLVideoElement) => element.pause());
    const samples = await page.evaluate(() => window.motionPlaybackProbe.samples);
    const transition = samples.filter((sample) => sample.ms >= before.ms && sample.ms <= resumed.ms);
    expect(transition.length).toBeGreaterThan(0);
    expect(transition.every((sample) => sample.image !== null)).toBe(true);

    await seek(page, cue.startMs + motionDurationMs + 20);
    await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
    const settled = await page.evaluate(() => window.captureMotionInk());
    expect(settled.alpha).toBeGreaterThan(0);
    // At 30 fps, the planner can cross four of its 15 opacity steps in one
    // frame. Read projected alpha and position so the exact PNG participates.
    const opacityStep = Math.ceil(15 * (1000 / 30) / motionDurationMs) / 15;
    const positionStep = 12 * 240 / 1080 * opacityStep;
    expect(Math.abs(before.alpha - paused.alpha) / settled.alpha).toBeLessThanOrEqual(opacityStep);
    expect(Math.abs(before.centerY - paused.centerY)).toBeLessThanOrEqual(1 + positionStep);

    for (const frame of exactFrames) {
      expect(frame.alpha).toBe(paused.alpha);
      expect(frame.centerY).toBe(paused.centerY);
    }
    const pausedStepIndex = steps.findIndex((step) => step.key === paused.key);
    expect(pausedStepIndex).toBeGreaterThanOrEqual(0);
    expect(stepIndex).toBeGreaterThan(pausedStepIndex);
    const displayed = steps[stepIndex];
    expect(displayed.atMs).toBeLessThanOrEqual(resumed.ms + 1);
    expect(resumed.ms - displayed.endMs).toBeLessThan(1000 / 30);
    // A different 8-bit rounding decision can contribute at most one alpha
    // level for each pixel of the independent projection that carries ink.
    expect(Math.abs(resumed.alpha - projected.alpha)).toBeLessThanOrEqual(projected.nonZeroPixels);
    expect(Math.abs(resumed.centerY - projected.centerY)).toBeLessThanOrEqual(1);
    const ramp = [paused, ...rampFrames];
    expect(steps.find(({ key }) => key === ramp.at(-1)!.key)?.opacity).toBe(1);
    for (let i = 1; i < ramp.length; i++) {
      expect(ramp[i].alpha - ramp[i - 1].alpha, ramp.map(({ alpha }) => alpha).join(' → '))
        .toBeGreaterThanOrEqual(-Math.max(ramp[i].nonZeroPixels, ramp[i - 1].nonZeroPixels));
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
    // A main-thread stall at Replay start (present on main too) can leave only
    // part of the opening sampled. Progression is observable only across more
    // than two 30 fps video frames.
    expect(opening.length).toBeGreaterThan(0);
    if (opening.at(-1)!.ms - opening[0].ms > 2000 / 30) {
      expect(new Set(opening.map((sample) => sample.image).filter(Boolean)).size).toBeGreaterThan(1);
    }
    expect(opening.every((sample) => sample.opacity === 1 && sample.transform === 'none')).toBe(true);
    // The cue boundary can pass between the player's frame callback and this
    // probe's read. Allow one 30 fps video frame, then require a caption.
    expect(samples.filter((sample) => sample.ms >= cue.startMs + 1000 / 30)
      .every((sample) => sample.image !== null)).toBe(true);
    expect(new Set(tail.map((sample) => sample.opacity)).size).toBeGreaterThan(2);
    expect(tail.at(-1)!.opacity).toBeLessThan(tail[0].opacity);
  });
}

test('Replay starts and finishes a Motion cue longer than the resting word cache', async ({ page }) => {
  const [cue] = (await open(page, 'long-replay')).captions;
  expect(cue.wordTiming?.words).toHaveLength(30);
  await openMotion(page);
  await startRecording(page);
  await page.getByRole('button', { name: 'Replay effect', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.motionPlaybackProbe.samples
    .some((sample) => !sample.paused && sample.mode === 'composited' && sample.image !== null)),
  { timeout: 24_000 }).toBe(true);
  await page.waitForFunction((time) => {
    const media = document.querySelector('video');
    return media?.paused && media.currentTime * 1000 >= time;
  }, cue.endMs);
});

test('Motion prewarms its first drawable paint while paused before the first cue', async ({ page }) => {
  await open(page, 'rise');
  await expect.poll(() => page.evaluate((time) => window.motionPlaybackProbe.requests.some((request) =>
    request.paint === 'resting' && request.status === 200 && !request.playing && request.timesMs.includes(time)), firstCueMs)).toBe(true);
  await expect(surface(page)).toHaveCount(0);
});

test('a paused resting warm-up survives a render before ratechange is delivered', async ({ page }) => {
  const project = fixture.projects.find(({ id }) => id === 'cache')!;
  const restingTime = project.captions[0].wordTiming!.words.at(-1)!.endMs!;
  const heldReply = Promise.withResolvers<void>();
  let intercepted = false;
  let replyReady = false;
  await page.route('**/api/video-export/cache/preview', async (route) => {
    const request = route.request();
    const { paint, timesMs } = request.postDataJSON();
    if (intercepted || paint !== 'resting' || !timesMs.includes(restingTime)
        || !request.headers().accept?.includes('application/x-ndjson')) return route.fallback();
    owned!.assertAlive();
    intercepted = true;
    // Keep the original browser fetch pending while the renderer's response
    // is available to the route. The same response is delivered on release.
    const response = await fetchOwnedRoute(route, harness);
    try {
      replyReady = true;
      await heldReply.promise;
      await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  });
  await page.addInitScript((time) => { window.motionInitialRestingWatch = { preset: 'fade', time }; }, restingTime);
  const targetRequests = () => page.evaluate((time) => window.motionPlaybackProbe.requests.filter((request) =>
    request.paint === 'resting' && request.timesMs.includes(time)), restingTime);
  try {
    await open(page, 'cache');
    await expect.poll(() => replyReady).toBe(true);
    const [initial, ...others] = await targetRequests();
    expect(others).toHaveLength(0);
    expect(initial).toMatchObject({ playing: false, stream: true });
    expect(initial.status).toBeUndefined();
    const changed = await video(page).evaluate(async (element: HTMLVideoElement) => {
      const deferred = Promise.withResolvers<void>();
      element.addEventListener('ratechange', (event) => {
        event.stopImmediatePropagation();
        deferred.resolve();
      }, { capture: true, once: true });
      element.playbackRate = 0.25;
      // The play listener requests a preview render without advancing the
      // paused video. Suppress the native ratechange until after that render.
      element.dispatchEvent(new Event('play'));
      await Promise.all([deferred.promise, new Promise(requestAnimationFrame).then(() => new Promise(requestAnimationFrame))]);
      return { paused: element.paused, rate: element.playbackRate };
    });
    expect(changed).toEqual({ paused: true, rate: 0.25 });
    expect((await targetRequests())[0]?.abortedAtMs).toBeUndefined();
    await video(page).evaluate((element) => element.dispatchEvent(new Event('ratechange')));
  } finally {
    heldReply.resolve();
  }
  await readRestingFrame(page, 'fade', restingTime);
  const completed = await targetRequests();
  expect(completed).toHaveLength(1);
  expect(completed[0].abortedAtMs).toBeUndefined();
});

for (const [id, preset] of [['review', 'rise'], ['review-pop', 'soft-pop']] as const) {
  test(`${preset} Review brackets follow the motion at full opacity`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, id);
    const focusMode = await reviewOptions(page);
    await focusMode.selectOption('brackets');
    await expect(focusMode).toHaveValue('brackets');
    // Give the focused resting paint time to decode during pre-roll, then
    // sample slowly enough to observe the initial zero-opacity planner step.
    await seek(page, firstCueMs - 200);
    await expect(page.locator('.native-caption-focus')).toHaveCount(0);
    await startRecording(page);
    await beginSlowPlayback(page, 0.0625);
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
  await page.getByRole('button', { name: 'Edit text', exact: true }).click();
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
  const project = fixture.projects.find(({ id }) => id === 'cache')!;
  const restingTime = project.captions[0].wordTiming!.words.at(-1)!.endMs;
  if (restingTime === null) throw new Error('The cache fixture must have a measured final word boundary.');
  await page.addInitScript((time) => { window.motionInitialRestingWatch = { preset: 'fade', time }; }, restingTime);
  await open(page, 'cache');
  const fade = await readRestingFrame(page, 'fade', restingTime);
  await openMotion(page);
  await seek(page, restingTime + 100);
  await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
  await beginSlowPlayback(page);
  const before = await rasterCount();
  expect(before).toBeGreaterThan(0);
  await watchRestingReply(page, 'rise', restingTime);
  await motionChoice(page, 'Rise').click();
  const rise = await readRestingFrame(page, 'rise', restingTime);
  expect(rise.png === fade.png).toBe(true);
  expect(rise.bounds).toEqual(fade.bounds);
  expect(await rasterCount()).toBe(before);
  expect(await video(page).evaluate((element: HTMLVideoElement) => !element.paused && element.currentTime < 2.5)).toBe(true);
});

for (const start of ['rise', 'fade'] as const) {
  test(`Rise overflow is visible during playback after ${start === 'fade' ? 'warming Fade' : 'a cold open'}`, async ({ page }) => {
    if (start === 'fade') {
      // Paused pre-roll can already fill the resting cache before Appearance opens.
      await page.addInitScript((time) => { window.motionInitialRestingWatch = { preset: 'fade', time }; }, firstCueMs);
    }
    await open(page, `overflow-${start}`);
    if (start === 'fade') {
      await readRestingFrame(page, 'fade', firstCueMs, true);
      await openMotion(page);
      await seek(page, firstCueMs + 300);
      await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
      await beginSlowPlayback(page);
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
