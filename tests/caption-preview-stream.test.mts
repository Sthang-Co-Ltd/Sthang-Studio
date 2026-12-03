import test, { after, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { buildCaptionWordTiming, DEFAULT_CAPTION_APPEARANCE, type CaptionPreviewFrame } from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-stream-preview-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
const { config } = await import('../apps/server/src/config.js');
const { buildAssDocument, buildPreviewAssDocuments, fontCapabilities } = await import('../apps/server/src/services/caption-renderer.js');
const { parseCaptionPreviewInput, renderCaptionPreview, renderCaptionPreviewStream } = await import('../apps/server/src/services/caption-preview.js');
const { CaptionOverflowError } = await import('../apps/server/src/services/caption-overflow.js');
const { disposePersistentCaptionPreviews, PreviewPngReader } = await import('../apps/server/src/services/persistent-caption-preview.js');
const fonts = await fontCapabilities();
const font = fonts.find((item) => item.available && item.boldAvailable);
assert.ok(font, 'Native preview tests need a local Khmer regular and bold face.');
const appearance = { ...DEFAULT_CAPTION_APPEARANCE, fontFamily: font.name, highlightMode: 'word' as const, highlightColor: '#D7FF4F' };
const caps = { subtitlesFilter: true, fonts, source: { displayWidth: 640, displayHeight: 360, rotation: 0 } };
const scope = { projectId: 'stream-test', mediaIdentity: 'synthetic-video' };
const captions = ['A', 'B', 'C', 'D'].map((letter, index) => {
  const words = ['ខ្មែរ', 'two', 'three', letter];
  const startMs = index * 800;
  const cue = { id: letter, text: words.join(' '), startMs, endMs: startMs + 780 };
  const wordTiming = buildCaptionWordTiming(cue, words.map((text, i) => ({
    id: String(i), text, startMs: startMs + i * 180, endMs: startMs + i * 180 + 150, spaceBefore: i > 0, timingSource: 'stt',
  })));
  assert.ok(wordTiming);
  return { ...cue, wordTiming };
});
const timesMs = captions.flatMap((cue) => [0, 180, 360, 540].map((delta) => cue.startMs + delta));
const body = { captions, appearance, timesMs, resolution: 'source', focusIndices: [0, 2] };
const input = parseCaptionPreviewInput(body, true);
type StreamEvent = Parameters<Parameters<typeof renderCaptionPreviewStream>[4]>[0];
const frameEvents = (events: StreamEvent[]) => events.filter((e) => e.type === 'frame');
const digest = (png: string) => createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex');
const identity = (frames: CaptionPreviewFrame[]) => frames.map(({ atMs, bounds, focusBounds, png }) => ({ atMs, bounds, focusBounds, png: digest(png) }));

function observeChildren(t: TestContext, start?: (args: string[], launch: (args: string[]) => ChildProcess) => ChildProcess) {
  const spawn = childProcess.spawn;
  const argsSeen: string[][] = [];
  const hook = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    argsSeen.push(args);
    const launch = (argv: string[]) => spawn(exe, argv, options);
    return start ? start(args, launch) : launch(args);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  return argsSeen;
}
const isStream = (args: string[]) => args.includes('image2pipe') && args.includes('pipe:1');
const isBounds = (args: string[]) => args.some((arg) => arg.includes('key=preflight'));
// Pace the real synthetic lavfi source so the test can deterministically observe a live child.
function paced(args: string[], rate: string) {
  const at = args.indexOf('-i');
  return [...args.slice(0, at), '-readrate', rate, ...args.slice(at)];
}
const scratch = async () => (await fs.readdir(path.join(config.exportDir, '.working'))).filter((name) => name.startsWith('preview-stream-'));
afterEach(() => disposePersistentCaptionPreviews());
after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

test('PNG framing splits concatenated images, accepts split headers/CRCs and keeps its byte limit per image', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==', 'base64');
  const reader = new PreviewPngReader(png.length);
  for (let split = 0; split <= png.length; split++) {
    const first = reader.pushMany(Buffer.concat([png, png, png.subarray(0, split)]));
    const last = reader.pushMany(png.subarray(split));
    assert.deepEqual([...first, ...last], [png, png, png]);
    assert.equal(reader.incomplete, false);
  }
});

test('frame identity uses the same frozen ASS as individual samples including gaps, overlaps, focus and motion', () => {
  const overlapping = [...captions, { id: 'extra', text: 'overlay', startMs: 180, endMs: 360 }];
  const sampleTimes = [0, 50, 180, 359, 360, 779, 780, 799, 800, 5000];
  for (const motionPreset of ['none', 'fade', 'rise', 'soft-pop'] as const) {
    const style = { ...appearance, motionPreset, backgroundEnabled: true, glowEnabled: true };
    for (const mask of [undefined, new Set([0, 2])]) {
      const compiled = buildPreviewAssDocuments(overlapping, style, 640, 360, sampleTimes, mask);
      assert.equal(compiled.document, buildAssDocument(overlapping, style, 640, 360, mask));
      assert.deepEqual(compiled.samples, sampleTimes.map((time) => buildAssDocument(overlapping, style, 640, 360, mask, time)));
    }
  }
});

test('the PNG LRU enforces both global limits, refreshes hits and clears only the invalidated project', async () => {
  const { previewFrameCache: cache } = await import('../apps/server/src/services/preview-frame-cache.js');
  const large = { png: Buffer.alloc(1024 * 1024), bounds: null };
  for (let i = 0; i < 64; i++) cache.put('a', String(i), large);
  assert.ok(cache.get('a', '0'));
  cache.put('b', '64', large);
  assert.equal(cache.get('a', '1'), undefined);
  assert.equal(cache.get('b', '0'), undefined);
  await disposePersistentCaptionPreviews('a');
  assert.equal(cache.get('a', '0'), undefined);
  assert.ok(cache.get('b', '64'));
  const small = { png: Buffer.from([0]), bounds: null };
  for (let i = 0; i < 512; i++) cache.put('a', 'small-' + i, small);
  assert.equal(cache.get('b', '64'), undefined);
  assert.ok(cache.get('a', 'small-0'));
});

test('cached samples on either side of a native millisecond rounding boundary match one-shot rendering', async () => {
  const clock = parseCaptionPreviewInput({ ...body, captions: [{ text: 'clock', startMs: 8030, endMs: 8110 }],
    focusIndices: [0], timesMs: [8029, 8030, 8031, 8109, 8110, 8111] });
  const reference = await renderCaptionPreview(clock, caps);
  const events: StreamEvent[] = [];
  for (const sample of [[8031, 8111], [8029, 8030, 8109, 8110]]) {
    await renderCaptionPreviewStream({ ...clock, timesMs: sample }, caps, {}, scope, (e) => events.push(e));
  }
  assert.deepEqual(identity(frameEvents(events).sort((a, b) => a.atMs - b.atMs)), identity(reference.frames));
});

test('sixteen word states stream progressively in one process with exact reference PNG bytes and focus boxes', { timeout: 30_000 }, async (t) => {
  const reference: CaptionPreviewFrame[] = [];
  for (const times of [timesMs.slice(0, 8), timesMs.slice(8)]) {
    reference.push(...(await renderCaptionPreview(parseCaptionPreviewInput({ ...body, timesMs: times }), caps)).frames);
  }
  let lastNativeFrame = false;
  let started = 0;
  let elapsed = 0;
  const argsSeen = observeChildren(t, (args, launch) => {
    const child = launch(isStream(args) ? paced(args, '2') : args);
    if (isStream(args)) {
      started = performance.now();
      child.once('close', () => { elapsed = performance.now() - started; });
      let log = '';
      child.stderr!.on('data', (chunk) => {
        log = (log + chunk).slice(-8192);
        if (/\[showinfo@caption_end [^\]]+\]\s+n:\s*15\s/.test(log)) lastNativeFrame = true;
      });
    }
    return child;
  });
  const events: StreamEvent[] = [];
  let early = false;
  await renderCaptionPreviewStream(input, caps, {}, scope, (e) => {
    if (e.type === 'frame' && e.atMs === timesMs[0]) early = !lastNativeFrame;
    events.push(e);
  });
  assert.ok(early && lastNativeFrame, 'the first validated frame preceded the final native end marker');
  assert.ok(elapsed > 5000, 'a progressing stream outlives its small-canvas inactivity timeout');
  assert.deepEqual(events.map((e) => e.type), ['meta', ...timesMs.map(() => 'frame'), 'done']);
  assert.deepEqual(identity(frameEvents(events)), identity(reference));
  assert.equal(argsSeen.filter(isStream).length, 1);
  assert.equal(argsSeen.filter(isBounds).length, 1);
  assert.ok(!argsSeen.some((args) => args.includes('-reinit_filter')));
  argsSeen.length = 0;
  const replay: StreamEvent[] = [];
  await renderCaptionPreviewStream(input, caps, {}, scope, (e) => replay.push(e));
  assert.deepEqual(identity(frameEvents(replay)), identity(reference));
  assert.equal(argsSeen.length, 0, 'verified frames and bounds need no native subprocess');
  // New project clocks which select the exact same frozen paint reuse the PNG.
  await renderCaptionPreviewStream({ ...input, timesMs: timesMs.map((time) => time + 10) }, caps, {}, scope, () => {});
  assert.equal(argsSeen.length, 0);
  await disposePersistentCaptionPreviews(scope.projectId);
  await renderCaptionPreviewStream({ ...input, timesMs: [0] }, caps, {}, scope, () => {});
  assert.deepEqual(argsSeen.map((args) => isStream(args) ? 'png' : 'bounds').sort(), ['bounds', 'png']);
  assert.deepEqual(await scratch(), []);
});

test('cold overflow kills the speculative renderer and emits no meta, cached frame, or new frame', async (t) => {
  await renderCaptionPreviewStream({ ...input, timesMs: [0] }, caps, {}, scope, () => {});
  const overflow = { ...input, captions: [...input.captions, { id: 'wide', startMs: 5000, endMs: 5500, text: 'W'.repeat(70) }] };
  let renderer: ChildProcess | undefined;
  observeChildren(t, (args, launch) => {
    if (isStream(args)) return renderer = launch(paced(args, '1'));
    return launch(args);
  });
  const events: StreamEvent[] = [];
  await assert.rejects(renderCaptionPreviewStream(overflow, caps, {}, scope, (e) => events.push(e)),
    (error) => error instanceof CaptionOverflowError && error.kind === 'overflow');
  assert.deepEqual(events, []);
  assert.ok(renderer?.killed);
  assert.deepEqual(await scratch(), []);
});

test('mixed cache hits and new samples stay in request order and isolate focus and media identities', async (t) => {
  const request = { ...input, focusIndices: undefined, timesMs: timesMs.slice(0, 4) };
  const reference = await renderCaptionPreview(request, caps);
  await renderCaptionPreviewStream({ ...request, timesMs: [request.timesMs[0], request.timesMs[3]] }, caps, {}, scope, () => {});
  const args = observeChildren(t);
  const events: StreamEvent[] = [];
  await renderCaptionPreviewStream(request, caps, {}, scope, (e) => events.push(e));
  assert.deepEqual(identity(frameEvents(events)), identity(reference.frames));
  const processes = args.filter(isStream);
  assert.equal(processes.length, 1);
  assert.equal(processes[0][processes[0].indexOf('-frames:v') + 1], '2');
  args.length = 0;
  await renderCaptionPreviewStream({ ...request, focusIndices: [0] }, caps, {}, scope, () => {});
  await renderCaptionPreviewStream(request, caps, {}, { ...scope, mediaIdentity: 'replacement' }, () => {});
  assert.equal(args.filter(isStream).length, 2);
  assert.equal(args.filter(isBounds).length, 0);
});

for (const invalidation of [false, true]) {
  test((invalidation ? 'project invalidation' : 'client abort') + ' closes both native children and releases scratch and render admission', { timeout: 15_000 }, async (t) => {
    const controller = new AbortController();
    const children: ChildProcess[] = [];
    let started!: () => void;
    const both = new Promise<void>((resolve) => { started = resolve; });
    observeChildren(t, (args, launch) => {
      if (!isStream(args) && !isBounds(args)) return launch(args);
      const child = launch(paced(args, '1'));
      children.push(child);
      if (children.length === 2) child.once('spawn', started);
      return child;
    });
    const events: StreamEvent[] = [];
    const result = renderCaptionPreviewStream(input, caps, { clientSignal: controller.signal }, scope, (e) => events.push(e));
    const rejected = assert.rejects(result);
    await both;
    if (invalidation) await disposePersistentCaptionPreviews(scope.projectId);
    else controller.abort();
    await rejected;
    assert.equal(children.length, 2);
    assert.ok(children.every((child) => child.killed && (child.exitCode !== null || child.signalCode !== null)));
    assert.deepEqual(events, []);
    assert.deepEqual(await scratch(), []);
    const single = { ...input, captions: [input.captions[0]], timesMs: [0] };
    await Promise.all([1, 2].map(() => renderCaptionPreviewStream(single, caps, {}, scope, () => {})));
  });
}

test('HTTP negotiates the stream, preserves the eight-frame JSON contract and returns ordinary JSON on overflow', async (t) => {
  const { default: router } = await import('../apps/server/src/routes/video-export.js');
  const { store } = await import('../apps/server/src/services/store.js');
  await fs.mkdir(config.uploadDir, { recursive: true });
  const filename = 'stream-http.mp4';
  execFileSync(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=640x360:r=1:d=1',
    '-threads', '1', '-c:v', 'libx264', path.join(config.uploadDir, filename)], { windowsHide: true });
  const media = { filename, originalName: filename, size: (await fs.stat(path.join(config.uploadDir, filename))).size, mimeType: 'video/mp4', url: '/media/' + filename };
  t.mock.method(store, 'getMedia', async () => ({ id: scope.projectId, media }));
  const app = express();
  app.use(express.json());
  app.use('/api/video-export', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/video-export/${scope.projectId}/preview`;
  const post = (accept: string, value = body) => fetch(url, { method: 'POST', headers: { accept, 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  assert.equal((await post('application/json')).status, 400);
  const json = await post('application/json', { ...body, timesMs: [0] });
  assert.equal(json.status, 200);
  assert.equal(json.headers.get('x-studio-preview-stream'), '16');
  assert.equal((await json.json()).frames.length, 1);
  const ndjson = 'application/x-ndjson';
  assert.equal((await post(ndjson, { ...body, timesMs: [...timesMs, 5000] })).status, 400);
  const stream = await post(ndjson);
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-type'), ndjson + '; charset=utf-8');
  assert.equal(stream.headers.get('cache-control'), 'private, no-store');
  assert.equal(stream.headers.get('x-studio-preview-stream'), '16');
  const events = (await stream.text()).trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(events.map((e) => e.type), ['meta', ...timesMs.map(() => 'frame'), 'done']);
  assert.deepEqual(events[0], { type: 'meta', width: 640, height: 360 });
  assert.deepEqual(frameEvents(events).map((e) => e.atMs), timesMs);
  const bad = await post(ndjson, { ...body, captions: [...captions, { id: 'wide', text: 'W'.repeat(70), startMs: 5000, endMs: 5500 }] });
  assert.equal(bad.status, 400);
  assert.match(bad.headers.get('content-type')!, /application\/json/);
  const error = await bad.json();
  assert.deepEqual(Object.keys(error).sort(), ['code', 'error']);
  assert.equal(error.code, 'CAPTION_OVERFLOW');

  // Kill a real renderer after a validated HTTP frame has arrived. The route
  // must finish the response with a protocol error and never report success.
  await disposePersistentCaptionPreviews(scope.projectId);
  let child: ChildProcess | undefined;
  observeChildren(t, (args, launch) => isStream(args) ? child = launch(paced(args, '4')) : launch(args));
  const interrupted = await post(ndjson);
  assert.equal(interrupted.status, 200);
  const received: string[] = [];
  let tail = '';
  for await (const bytes of interrupted.body!) {
    const lines = (tail + Buffer.from(bytes).toString()).split('\n');
    tail = lines.pop()!;
    for (const line of lines) {
      const event = JSON.parse(line);
      received.push(event.type);
      if (event.type === 'frame' && !child!.killed) child!.kill();
    }
  }
  assert.equal(tail, '');
  assert.equal(received[0], 'meta');
  assert.ok(received.includes('frame'));
  assert.equal(received.at(-1), 'error');
  assert.equal(received.includes('done'), false);
  assert.deepEqual(await scratch(), []);
});
