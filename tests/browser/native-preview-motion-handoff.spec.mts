import type { Page } from '@playwright/test';
import { test, expect } from './owned-test.mjs';
import fs from 'node:fs/promises';
import { buildCaptionWordTiming, planCaptionRenderStates, type CaptionMotionPreset } from '@kcs/shared';
import { captionPreviewReplayStates } from '../../apps/web/src/caption-preview-plan.js';
import { safeFrontendUrl, verifyOwnedStateRoot } from './harness-config.mjs';
import { startOwnedApi, stopOwnedApi, type OwnedApi } from './owned-api-harness.mjs';
import { fetchOwnedRoute, installBrowserNetworkGuard } from './owned-browser-routes.mjs';
import { fixtureProject, harness, observedApiEntry, prepareMotionFixture } from './native-preview-motion-playback-fixture.mjs';

const presets = ['fade', 'rise', 'soft-pop'] as const;
const makeProject = (size: number, preset: CaptionMotionPreset, id = `handoff-${preset}`) => {
  const project = fixtureProject(id, preset, size);
  project.captions = project.captions.slice(0, 2);
  project.captionAppearance = { ...project.captionAppearance!, highlightMode: 'off' };
  return project;
};
let fixture: Awaited<ReturnType<typeof prepareMotionFixture>>;
let owned: OwnedApi;
test.beforeAll(async () => {
  fixture = await prepareMotionFixture((size) => {
    const replay = makeProject(size, 'fade', 'handoff-replay');
    replay.captionAppearance = { ...replay.captionAppearance!, motionDurationMs: 400, highlightMode: 'word' };
    const cue = replay.captions[0];
    const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
    cue.text = words.join(' ');
    const bounds = [0, 20, 40, 60, 80, 100, 120, cue.endMs - cue.startMs];
    cue.wordTiming = buildCaptionWordTiming(cue, words.map((text, index) => ({
      id: `replay-word-${index}`, text, spaceBefore: index > 0, timingSource: 'stt',
      startMs: cue.startMs + bounds[index], endMs: cue.startMs + bounds[index + 1],
    })));
    return [...presets.map((preset) => makeProject(size, preset)), replay];
  });
  owned = await startOwnedApi(fixture.root, { entry: observedApiEntry });
});
test.afterAll(async () => {
  if (!owned) return;
  await stopOwnedApi(owned);
  await fs.rm(verifyOwnedStateRoot(fixture.root, harness), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Dispatch = { paint: string; times: number[]; stream: boolean; complete: boolean };
declare global {
  interface Window {
    handoffRequests: Dispatch[];
    setHandoffTime(ms: number): void;
  }
}
const video = (page: Page) => page.locator('.media-stage video');
const surface = (page: Page) => page.locator('.native-caption-surface');

async function open(page: Page, id: string, truncateAt?: number) {
  const project = fixture.projects.find((item) => item.id === id)!;
  await page.addInitScript(() => {
    localStorage.setItem('sthang:first-run-dismissed:v1', '1');
    localStorage.setItem('sthang:project-guide-seen:v1', '1');
    localStorage.setItem('kcs:profile-migrated:v1', '1');
    Object.defineProperty(window, 'EventSource', { value: undefined, configurable: true });
    const fetchPreview = window.fetch;
    window.handoffRequests = [];
    window.fetch = async (input, init) => {
      if (!/\/api\/video-export\/[^/]+\/preview$/.test(String(input)) || typeof init?.body !== 'string') return fetchPreview(input, init);
      const { paint = 'exact', timesMs: times } = JSON.parse(init.body);
      const stream = new Headers(init.headers).get('Accept')?.includes('application/x-ndjson') ?? false;
      const request = { paint, times, stream, complete: false };
      window.handoffRequests.push(request);
      const response = await fetchPreview(input, init).catch((error) => { request.complete = true; throw error; });
      if (!response.body || !response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
        request.complete = true;
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done) { request.complete = true; controller.close(); }
            else controller.enqueue(value);
          } catch (error) { request.complete = true; controller.error(error); }
        },
        cancel() { request.complete = true; return reader.cancel(); },
      }, { highWaterMark: 0 });
      return new Response(body, { status: response.status, headers: response.headers });
    };
  });
  await installBrowserNetworkGuard(page.context(), harness);
  for (const pattern of ['**/api/video-export/*/preview*', '**/media/motion-portrait.mp4*']) {
    await page.route(pattern, async (route) => {
      owned.assertAlive();
      const body = route.request().postDataJSON();
      if (truncateAt !== undefined && !body?.paint && body?.timesMs?.[0] === truncateAt
        && route.request().headers().accept?.includes('application/x-ndjson')) {
        const response = await fetchOwnedRoute(route, harness);
        try {
          const prefix = (await response.text()).split('\n').slice(0, 2);
          expect(prefix.map((line) => JSON.parse(line).type)).toEqual(['meta', 'frame']);
          await route.fulfill({ response, body: `${prefix.join('\n')}\n` });
        } finally { await response.dispose(); }
      } else await route.continue({ url: safeFrontendUrl(route.request().url(), harness) });
    });
  }
  await page.goto('/');
  await page.getByRole('button', { name: 'All projects', exact: true }).click();
  await page.getByRole('button', { name: `Open Motion playback ${id}`, exact: true }).click();
  await expect.poll(() => video(page).evaluate((element: HTMLVideoElement) => element.videoWidth)).toBe(1080);
  await video(page).evaluate((element: HTMLVideoElement) => {
    let time = 0;
    let paused = true;
    let seeking = false;
    window.setHandoffTime = (ms) => { time = ms / 1000; element.dispatchEvent(new Event('timeupdate')); };
    Object.defineProperties(element, {
      currentTime: { get: () => time, set: (value: number) => {
        time = value;
        seeking = true;
        queueMicrotask(() => {
          element.dispatchEvent(new Event('seeking'));
          seeking = false;
          element.dispatchEvent(new Event('seeked'));
          element.dispatchEvent(new Event('timeupdate'));
        });
      } },
      paused: { get: () => paused }, seeking: { get: () => seeking },
      play: { value: async () => { paused = false; element.dispatchEvent(new Event('play')); element.dispatchEvent(new Event('playing')); } },
      pause: { value: () => { if (!paused) { paused = true; element.dispatchEvent(new Event('pause')); } } },
    });
  });
  await expect.poll(() => page.evaluate(() => window.handoffRequests.some(({ paint, complete }) => paint === 'resting' && complete))).toBe(true);
  const states = planCaptionRenderStates(project.captions, project.captionAppearance!.highlightMode === 'word', project.captionAppearance);
  return { project, states };
}

async function sample(page: Page, state: { atMs: number; key: string; paintKey?: string }) {
  await page.evaluate((time) => window.setHandoffTime(time), state.atMs + 1);
  await expect(surface(page)).toHaveAttribute('data-paint-key', state.paintKey ?? state.key);
  return surface(page).evaluate(async (overlay) => {
    const canvas = document.createElement('canvas');
    canvas.width = 135;
    canvas.height = 240;
    const ctx = canvas.getContext('2d')!;
    const frame = overlay.getBoundingClientRect();
    const layers = [...overlay.querySelectorAll('img')];
    let scale = 1;
    for (const image of layers) {
      await image.decode();
      const ink = image.getBoundingClientRect();
      const style = getComputedStyle(image);
      ctx.globalCompositeOperation = style.mixBlendMode === 'plus-lighter' ? 'lighter' : 'source-over';
      ctx.globalAlpha = Number(style.opacity);
      ctx.drawImage(image, (ink.x - frame.x) * canvas.width / frame.width, (ink.y - frame.y) * canvas.height / frame.height,
        ink.width * canvas.width / frame.width, ink.height * canvas.height / frame.height);
      if (image.matches('.native-caption-image')) scale = ink.width / frame.width;
    }
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let alpha = 0;
    let weightedY = 0;
    let inked = 0;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i]) inked++;
      alpha += pixels[i];
      weightedY += pixels[i] * Math.floor(i / (4 * canvas.width));
    }
    const focus = overlay.querySelector('.review-focus-corner');
    let focusOpacity = focus ? 1 : null;
    if (focusOpacity !== null) for (let node = focus; node && node !== overlay; node = node.parentElement) {
      focusOpacity *= Number(getComputedStyle(node).opacity);
    }
    return { mode: overlay.getAttribute('data-preview-mode'), alpha, inked, centerY: alpha ? weightedY / alpha : null, scale, focusOpacity };
  });
}

type Sample = Awaited<ReturnType<typeof sample>>;
const assertMonotone = (samples: Sample[], sign: 1 | -1) => {
  for (let i = 1; i < samples.length; i++) {
    const previous = samples[i - 1];
    const next = samples[i];
    expect(sign * (next.alpha - previous.alpha), samples.map(({ alpha }) => alpha).join(' → ')).toBeGreaterThanOrEqual(-Math.max(previous.inked, next.inked));
  }
};
const play = (page: Page) => video(page).evaluate((element: HTMLVideoElement) => element.play());
const pause = (page: Page) => video(page).evaluate((element: HTMLVideoElement) => element.pause());

async function pauseAt(page: Page, atMs: number) {
  await play(page);
  await page.evaluate((time) => window.setHandoffTime(time), atMs + 1);
  await pause(page);
  await expect(surface(page)).toHaveAttribute('data-preview-mode', 'exact');
  await expect.poll(() => page.evaluate((time) => window.handoffRequests.some(({ paint, times, stream, complete }) =>
    paint === 'exact' && times[0] === time && stream && complete), atMs)).toBe(true);
}

for (const [preset, exit] of [...presets.map((preset) => [preset, false] as const), ['rise', true] as const]) {
  test(`warmed ${preset} ${exit ? 'exit' : 'entrance'} tail displays exact pixels`, async ({ page }) => {
    const { states, project } = await open(page, `handoff-${preset}`);
    const cue = project.captions[0];
    const mid = exit ? cue.endMs - 90 : cue.startMs + 80;
    const tail = states.filter((state) => state.key === '0' && state.atMs >= mid
      && (exit || state.atMs <= cue.startMs + 160));
    await pauseAt(page, tail[0].atMs);
    const samples = [await sample(page, tail[0])];
    await play(page);
    for (const state of tail.slice(1)) samples.push(await sample(page, state));
    console.log(`Warmed ${preset} ${exit ? 'exit' : 'entrance'} alpha: ${samples.map(({ alpha }) => alpha).join(' → ')}`);
    assertMonotone(samples, exit ? -1 : 1);
    expect(samples.map(({ mode }) => mode)).toEqual(tail.map(() => 'exact'));
  });
}

for (const preset of ['rise', 'soft-pop'] as const) {
  test(`truncated ${preset} pause stream preserves alpha, geometry and focus`, async ({ page }) => {
    const atMs = 480;
    const { states } = await open(page, `handoff-${preset}`, atMs);
    await page.locator('.stage-rail').getByRole('button', { name: /^Review\b/ }).click();
    await page.getByText('More review options', { exact: true }).click();
    await page.getByLabel('Review focus', { exact: true }).selectOption('brackets');
    const tail = states.filter((state) => state.key === '0' && state.atMs >= atMs && state.atMs <= 560);
    expect(tail[0].atMs).toBe(atMs);
    // Warm the same focus mask before the pause; a cold resting image would
    // measure the network's latency instead of the handoff's paint.
    await play(page);
    const seed = states.find((state) => state.key === '0' && state.atMs > 560)!;
    await sample(page, seed);
    await video(page).evaluate((element: HTMLVideoElement) => { element.currentTime = 0.39; });
    await pauseAt(page, atMs);
    const samples = [await sample(page, tail[0])];
    const startRequests = await page.evaluate(() => window.handoffRequests.length);
    await play(page);
    for (const state of tail.slice(1)) samples.push(await sample(page, state));
    assertMonotone(samples, 1);
    expect(samples.slice(1, -1).map(({ mode }) => mode)).toEqual(tail.slice(1, -1).map(() => 'bridged'));
    expect(samples.every(({ focusOpacity }) => focusOpacity === 1)).toBe(true);
    const values = samples.map(({ centerY, scale }) => preset === 'rise' ? centerY! : scale);
    if (preset === 'rise') for (let i = 1; i < values.length; i++) expect(Math.abs(values[i] - values[i - 1])).toBeLessThanOrEqual(1);
    else expect(values.slice(1)).toEqual([...values.slice(1)].sort((a, b) => a - b));
    const primary = page.locator('.native-caption-image');
    const signature = () => primary.evaluate(async (image: HTMLImageElement) => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(image.src));
      return Array.from(new Uint8Array(digest));
    });
    const settled = await signature();
    await sample(page, seed);
    expect(await signature()).toEqual(settled);
    expect(await page.evaluate(() => window.handoffRequests.length)).toBe(startRequests);
  });
}

test('prepared Replay opening can end inside an entrance without a backward step', async ({ page }) => {
  const { project, states } = await open(page, 'handoff-replay');
  const [cue, next] = project.captions;
  expect(cue.endMs).toBe(next.startMs);
  const opening = captionPreviewReplayStates(states, cue.startMs - 120, cue.endMs + 120);
  const last = opening.at(-1)!;
  expect(opening).toHaveLength(16);
  expect(last.cueOpacities![0].opacity).toBeLessThan(1);
  await page.locator('.stage-rail').getByRole('button', { name: /^Appearance\b/ }).click();
  await page.getByRole('button', { name: 'Replay effect', exact: true }).click();
  await expect.poll(() => video(page).evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
  const samples = [];
  for (const state of opening) samples.push(await sample(page, state));
  expect(samples.every(({ mode }) => mode === 'exact')).toBe(true);
  const cutover = states.filter((state) => state.key === last.key && state.atMs >= last.endMs).slice(0, 2);
  const edge = [samples.at(-1)!];
  for (const state of cutover) edge.push(await sample(page, state));
  assertMonotone(edge, 1);
});

test('a later play-through ignores stale paused exact paints in a composited ramp', async ({ page }) => {
  const { states } = await open(page, 'handoff-fade');
  const mid = states.find((state) => state.key === '0' && state.atMs >= 480)!;
  await pauseAt(page, mid.atMs);
  await play(page);
  await sample(page, states[states.indexOf(mid) + 1]);
  await pause(page);
  await video(page).evaluate((element: HTMLVideoElement) => { element.currentTime = 0.39; });
  await play(page);
  const ramp = states.filter((state) => state.key === '0' && state.atMs > 400 && state.atMs < 560);
  const samples = [];
  for (const state of ramp) samples.push(await sample(page, state));
  assertMonotone(samples, 1);
  expect(samples.every(({ mode }) => mode === 'composited')).toBe(true);
});
