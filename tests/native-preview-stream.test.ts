import test from 'node:test';
import assert from 'node:assert/strict';
import type { CaptionRenderState } from '@kcs/shared';
import { DEFAULT_CAPTION_APPEARANCE } from '@kcs/shared';
import { CaptionPreviewResponseError, readCaptionPreviewResponse } from '../apps/web/src/native-preview-response.js';
import { nativePreviewWindow, planNativePreviewBatch, retainNativePreviewStream } from '../apps/web/src/native-preview-scheduler.js';
import { parseStreamCapabilityHeader, readNativePreviewStream, receiveNativePreviewBatch } from '../apps/web/src/native-preview-stream.js';

const meta = { type: 'meta', width: 640, height: 360 };
const frame = (atMs: number) => ({ type: 'frame', atMs, png: 'aGVsbG8=', bounds: null });
const done = { type: 'done' };
const ndjson = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join('\n');
const signal = () => new AbortController().signal;
const noop = () => {};
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => { resolve = ready; });
  return { promise, resolve };
}

test('only an integer streaming capability enables batches, capped at 16', () => {
  assert.equal(parseStreamCapabilityHeader(new Response()), 0);
  for (const [value, limit] of [['1', 0], ['-2', 0], ['2.9', 0], ['1e1', 0], ['2, 8', 0], ['2', 2], ['12', 12], ['128', 16]] as const) {
    assert.equal(parseStreamCapabilityHeader(new Response(null, { headers: { 'X-Studio-Preview-Stream': value } })), limit);
  }
});

test('published frames precede EOF, preserve chunk order and apply backpressure to the decoder', async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const live = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
  const encoder = new TextEncoder();
  const observations: (string | number)[] = [];
  const release = gate();
  const started = gate();
  const reading = readNativePreviewStream(new Response(live), (size) => {
    assert.deepEqual(size, { width: 640, height: 360 });
    observations.push('meta');
  }, async ({ atMs }) => {
    observations.push(atMs);
    if (atMs === 100) { started.resolve(); await release.promise; }
  }, signal());
  const opening = encoder.encode(ndjson({ ...meta, label: 'ខ្មែរ' }, frame(100), frame(200)) + '\r\n');
  const split = opening.findIndex((byte) => byte > 127) + 1;
  source.enqueue(opening.slice(0, split));
  source.enqueue(opening.slice(split));
  await started.promise;
  assert.deepEqual(observations, ['meta', 100]);
  release.resolve();
  source.enqueue(encoder.encode(JSON.stringify(done))); // No trailing newline.
  source.close();
  await reading;
  assert.deepEqual(observations, ['meta', 100, 200]);
});

test('split UTF-8 server errors preserve their text, code and retryability after a published frame', async () => {
  const message = 'ទំហំធំពេក';
  const bytes = new TextEncoder().encode(ndjson(meta, frame(0), { type: 'error', error: message, code: 'CAPTION_OVERFLOW' }));
  const response = new Response(new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } }));
  const frames: number[] = [];
  await assert.rejects(readNativePreviewStream(response, noop, (item) => { frames.push(item.atMs); }, signal()), (error) => {
    assert.ok(error instanceof CaptionPreviewResponseError);
    assert.equal(error.message, message);
    assert.equal(error.code, 'CAPTION_OVERFLOW');
    assert.equal(error.serverText, true);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.deepEqual(frames, [0]);
  await assert.rejects(readNativePreviewStream(new Response(ndjson({ type: 'error', error: 'Caption preview is busy.' })),
    noop, noop, signal()), { retryable: true, status: 429, serverText: true });
});

test('a typed interruption after a frame preserves that frame and is retryable despite HTTP 200', async () => {
  const response = new Response(ndjson(meta, frame(0), { type: 'error', error: 'Caption preview timed out.',
    code: 'CAPTION_PREVIEW_STREAM_INTERRUPTED' }));
  const frames: number[] = [];
  await assert.rejects(readNativePreviewStream(response, noop, (item) => { frames.push(item.atMs); }, signal()),
    { code: 'CAPTION_PREVIEW_STREAM_INTERRUPTED', status: 200, retryable: true });
  assert.deepEqual(frames, [0]);
});

test('abort cancels a stalled reader, rejects the read and releases its lock', async () => {
  let cancellations = 0;
  const controller = new AbortController();
  const body = new ReadableStream<Uint8Array>({ cancel() { cancellations++; } });
  const reading = readNativePreviewStream(new Response(body), noop, noop, controller.signal);
  controller.abort();
  await assert.rejects(reading, { name: 'AbortError' });
  assert.equal(cancellations, 1);
  assert.equal(body.locked, false);
});

test('malformed events, missing headers and truncated responses cannot complete as successful streams', async () => {
  for (const wire of ['', '{oops}', ndjson(frame(0), done), ndjson(done), ndjson(meta, frame(0)),
    ndjson(meta, { ...frame(0), bounds: {} }, done), ndjson(meta, done, frame(0))]) {
    await assert.rejects(readNativePreviewStream(new Response(wire), noop, noop, signal()),
      { name: 'CaptionPreviewResponseError', retryable: true });
  }
});

const words: CaptionRenderState[] = Array.from({ length: 40 }, (_, n) => ({
  atMs: n * 120, endMs: n * 120 + 100, text: 'ខ្មែរ', key: String(n), paintKey: 'word-' + n,
}));
const timeline = words.flatMap((word) => [word, { key: '', text: '', atMs: word.endMs, endMs: word.endMs + 20 }]);
const paintKey = (state: CaptionRenderState) => state.paintKey!;

test('negotiated current and lookahead count drawable words across gaps, skip cached keys and cap 4K requests', () => {
  for (const temporal of [true, false]) {
    const plan = (index: number, cached: Set<string>, limit = 16, highResolution = false) =>
      planNativePreviewBatch(timeline, index, cached, temporal, false, paintKey, limit, highResolution);
    assert.deepEqual(plan(0, new Set()), { kind: 'current', states: words.slice(0, 16) });
    const cached = new Set([paintKey(words[0])]);
    assert.deepEqual(plan(0, cached), { kind: 'prefetch', states: words.slice(1, 17) });
    assert.deepEqual(plan(1, cached), { kind: 'prefetch', states: words.slice(1, 17) });
    assert.deepEqual(plan(0, cached, 16, true)?.states, words.slice(1, 9));
    assert.deepEqual(plan(0, cached, 3)?.states, words.slice(1, 4));
    assert.equal(plan(0, new Set(words.slice(0, 17).map(paintKey))), null);
  }
});

test('one stream remains active through gaps, cached words and undelivered current targets until a seek leaves it', () => {
  const pending = new Set(words.slice(1, 17).map(paintKey));
  const cached = new Set([paintKey(words[0])]);
  let previousMs = 0;
  const retain = (index: number, timeMs: number) => {
    const kind = retainNativePreviewStream(timeline, index, cached, pending, timeMs, previousMs, 16, false, paintKey);
    previousMs = timeMs;
    return kind;
  };
  assert.equal(retain(0, 50), 'prefetch');
  assert.equal(retain(1, 110), 'prefetch');
  assert.equal(retain(2, 120), 'current');
  pending.delete(paintKey(words[1]));
  cached.add(paintKey(words[1]));
  assert.equal(retain(2, 150), 'prefetch');
  assert.equal(retain(3, 235), 'prefetch');
  assert.equal(retain(4, 240), 'current');
  assert.equal(retain(0, 70), null);
  assert.equal(retain(60, 3600), null);
  assert.equal(retain(61, 3700), null);
});

test('without negotiation, planning and pinning keep their Phase 1 limits', () => {
  for (const paused of [true, false]) for (const temporal of [true, false]) {
    for (const cached of [new Set<string>(), new Set([paintKey(words[0])])]) {
      const plan = planNativePreviewBatch(timeline, 0, cached, temporal, paused, paintKey, 0);
      assert.deepEqual(plan, planNativePreviewBatch(timeline, 0, cached, temporal, paused, paintKey));
      assert.equal(plan?.states.length, cached.size && paused && temporal ? 4 : 1);
    }
  }
  assert.deepEqual(nativePreviewWindow(timeline, 0, 0), timeline.slice(0, 9));
});

test('missing focus, oversized decode dimensions and incomplete target lists never publish an exact frame', async () => {
  const look = { appearance: DEFAULT_CAPTION_APPEARANCE, resolution: 'source' as const };
  const receive = (wire: string, needsFocus: boolean, blocked: (key: string, reason: string) => void) =>
    receiveNativePreviewBatch(new Response(wire, { headers: { 'Content-Type': 'application/x-ndjson' } }), words.slice(0, 1), { keyOf: paintKey, needsFocus: () => needsFocus },
      look, signal(), () => assert.fail('no frame may publish'), blocked);
  const blocked: string[][] = [];
  const record = (key: string, reason: string) => { blocked.push([key, reason]); };
  await receive(ndjson(meta, frame(0), done), true, record);
  await receive(ndjson({ ...meta, width: 8192, height: 4096 }, frame(0), done), false, record);
  assert.deepEqual(blocked, [['word-0', 'focus'], ['word-0', 'dimensions']]);
  await assert.rejects(receive(ndjson(meta, done), false, record), { retryable: true });
});

test('ordinary JSON preview responses keep their status and server error metadata', async () => {
  for (const status of [400, 429, 500]) {
    await assert.rejects(readCaptionPreviewResponse(new Response(JSON.stringify({ error: 'Fixture', code: 'test-code' }), { status }),
      'media.caption.renderFailedStatus'), { status, code: 'test-code', serverText: true, retryable: status === 429 });
  }
});

test('cache pressure cancels only the speculative tail and keeps the previously published image', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  let decodes = 0;
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: class { async decode() { decodes++; } } });
  let cancellations = 0;
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(ndjson(meta, frame(0), frame(120), frame(240)) + '\n'));
  }, cancel() { cancellations++; } });
  const published: number[] = [];
  const blocked: string[] = [];
  try {
    await receiveNativePreviewBatch(new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } }), words.slice(0, 3),
      { keyOf: paintKey, needsFocus: () => false }, { appearance: DEFAULT_CAPTION_APPEARANCE, resolution: 'source' }, signal(),
      (_, image) => {
        if (published.length) return false;
        published.push(image.atMs);
        return true;
      }, (key, reason) => { blocked.push(key, reason); });
    assert.deepEqual(published, [0]);
    assert.deepEqual(blocked, ['word-1', 'limit']);
    assert.equal(decodes, 2);
    assert.equal(cancellations, 1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Image', original);
    else Reflect.deleteProperty(globalThis, 'Image');
  }
});

test('an aborted decode cannot publish or overlap a replacement batch served as JSON', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  const started = gate(), release = gate();
  let active = 0, peak = 0;
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: class {
    async decode() { peak = Math.max(peak, ++active); started.resolve(); await release.promise; active--; }
  } });
  const published: number[] = [];
  const receive = (response: Response, index: number, signal: AbortSignal) => receiveNativePreviewBatch(response, [words[index]],
    { keyOf: paintKey, needsFocus: () => false }, { appearance: DEFAULT_CAPTION_APPEARANCE, resolution: 'source' }, signal,
    (_, image) => { published.push(image.atMs); return true; }, () => assert.fail('unexpected refusal'));
  try {
    const controller = new AbortController();
    const old = receive(new Response(ndjson(meta, frame(0), done), { headers: { 'Content-Type': 'application/x-ndjson' } }), 0, controller.signal);
    await started.promise;
    controller.abort();
    const fresh = receive(Response.json({ ...meta, frames: [frame(120)] }), 1, signal());
    await new Promise((ready) => setImmediate(ready));
    release.resolve();
    await assert.rejects(old, { name: 'AbortError' });
    await fresh;
    assert.equal(peak, 1);
    assert.deepEqual(published, [120]);
  } finally {
    release.resolve();
    if (original) Object.defineProperty(globalThis, 'Image', original);
    else Reflect.deleteProperty(globalThis, 'Image');
  }
});
