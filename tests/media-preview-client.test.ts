import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { checkMediaPreviewCopy, MAX_PREVIEW_STATUS_BYTES, PREVIEW_REQUEST_TIMEOUT_MS, requestMediaPreview } from '../apps/web/src/media-preview-client.js';

async function flushMicrotasks(turns = 8) {
  for (let index = 0; index < turns; index++) await Promise.resolve();
}

test('preview deadline bounds missing headers and stalled JSON bodies; abort remains distinct', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let body = false;
  const server = http.createServer((_req, res) => {
    if (body) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const original = globalThis.fetch;
  let lastSignal: AbortSignal | undefined;
  let receivedHeaders = false;
  let onHeaders: (() => void) | undefined;
  globalThis.fetch = async (input, init) => {
    lastSignal = init?.signal ?? undefined;
    const response = await original(origin + input, init);
    receivedHeaders = true;
    onHeaders?.();
    return response;
  };
  async function waitForStall(request: Promise<unknown>, ready: Promise<unknown>) {
    await Promise.race([ready, request.then(() => assert.fail('Expected the loopback request to stall'))]);
    // Let the client handle the Response and start reading if headers arrived.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lastSignal?.aborted, false);
  }
  async function expectTimeout(request: Promise<unknown>, ready: Promise<unknown>) {
    await waitForStall(request, ready);
    // Advance the deadline only after the real connection is at the intended stall.
    t.mock.timers.tick(60);
    await assert.rejects(request, /did not respond/);
    assert.equal(lastSignal?.aborted, true);
  }
  try {
    // Server never ends or closes these sockets; settling requires the client's
    // own deadline abort to tear down the fetch/body stream.
    for (body of [false, true]) {
      const ready = body ? new Promise<void>((resolve) => { onHeaders = resolve; }) : once(server, 'request');
      await expectTimeout(requestMediaPreview('test', 'test.mp4', 'POST', undefined, false, 60), ready);
      assert.equal(receivedHeaders, body);
    }
    body = false;
    onHeaders = undefined;
    const headReady = once(server, 'request');
    await expectTimeout(checkMediaPreviewCopy('/api/media-preview/test/file/exact.mp4', undefined, 60), headReady);

    const abort = new AbortController(); abort.abort();
    await assert.rejects(requestMediaPreview('test', 'test.mp4', 'GET', abort.signal), { name: 'AbortError' });

    // Wait for headers + partial '{' to reach the client before aborting, so
    // the active-abort check deterministically exercises a stalled body.
    body = true;
    const headersReady = new Promise<void>((resolve) => { onHeaders = resolve; });
    const activeAbort = new AbortController();
    const active = requestMediaPreview('test', 'test.mp4', 'GET', activeAbort.signal);
    await waitForStall(active, headersReady);
    activeAbort.abort();
    await assert.rejects(active, { name: 'AbortError' });
  } finally {
    globalThis.fetch = original;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test('preview deadline enforces exact timeoutMs on headers and stalled bodies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = globalThis.fetch;
  try {
    // 1. Missing headers: stays pending at timeoutMs - 1, rejects at exact timeoutMs.
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => {
      capturedSignal = init?.signal ?? undefined;
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
    let settled = false;
    const missingHeaders = requestMediaPreview('test', 'test.mp4', 'POST', undefined, false, 60)
      .finally(() => { settled = true; });
    missingHeaders.catch(() => {});
    t.mock.timers.tick(59);
    await flushMicrotasks();
    assert.equal(settled, false);
    assert.equal(capturedSignal?.aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(missingHeaders, /did not respond/);
    assert.equal(capturedSignal?.aborted, true);

    // 2. Stalled JSON body after partial '{': stays pending at timeoutMs - 1,
    // rejects and cancels the body stream at exact timeoutMs.
    let bodyCancelled = false;
    let resolveStalledRead!: () => void;
    const stalledRead = new Promise<void>((resolve) => { resolveStalledRead = resolve; });
    globalThis.fetch = async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      let sentPrefix = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sentPrefix) {
            resolveStalledRead();
          } else {
            sentPrefix = true;
            controller.enqueue(new TextEncoder().encode('{'));
          }
        },
        cancel() { bodyCancelled = true; },
      }, { highWaterMark: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    settled = false;
    const stalledBody = requestMediaPreview('test', 'test.mp4', 'POST', undefined, false, 60)
      .finally(() => { settled = true; });
    stalledBody.catch(() => {});
    await stalledRead;
    t.mock.timers.tick(59);
    await flushMicrotasks();
    assert.equal(settled, false);
    assert.equal(bodyCancelled, false);
    t.mock.timers.tick(1);
    assert.equal(capturedSignal?.aborted, true);
    assert.equal(bodyCancelled, true, 'The deadline must cancel a pending body read');
    await assert.rejects(stalledBody, /did not respond/);

    // 3. Default deadline uses PREVIEW_REQUEST_TIMEOUT_MS, and HEAD honors custom timeoutMs.
    globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
    settled = false;
    const defaultDeadline = requestMediaPreview('test', 'test.mp4', 'GET')
      .finally(() => { settled = true; });
    defaultDeadline.catch(() => {});
    t.mock.timers.tick(PREVIEW_REQUEST_TIMEOUT_MS - 1);
    await flushMicrotasks();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await assert.rejects(defaultDeadline, /did not respond/);

    settled = false;
    const stalledHead = checkMediaPreviewCopy('/api/media-preview/test/file/exact.mp4', undefined, 60)
      .finally(() => { settled = true; });
    stalledHead.catch(() => {});
    t.mock.timers.tick(59);
    await flushMicrotasks();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await assert.rejects(stalledHead, /did not respond/);
  } finally {
    globalThis.fetch = original;
  }
});

test('preview deadline preserves the first abort even when fetch settles late', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = globalThis.fetch;
  try {
    let capturedSignal: AbortSignal | undefined;
    let rejectFetch!: (reason: unknown) => void;
    globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => {
      capturedSignal = init?.signal ?? undefined;
      rejectFetch = reject;
    });
    for (const preAborted of [true, false]) {
      const caller = new AbortController();
      if (preAborted) caller.abort();
      const pending = requestMediaPreview('test', 'test.mp4', 'GET', caller.signal, false, 20);
      pending.catch(() => {});
      if (!preAborted) {
        t.mock.timers.tick(10);
        caller.abort();
      }
      t.mock.timers.tick(50);
      rejectFetch(capturedSignal!.reason);
      await assert.rejects(pending, { name: 'AbortError' });
    }

    const caller = new AbortController();
    const pending = requestMediaPreview('test', 'test.mp4', 'GET', caller.signal, false, 20);
    t.mock.timers.tick(20);
    caller.abort();
    rejectFetch(capturedSignal!.reason);
    await assert.rejects(pending, /did not respond/);
  } finally {
    globalThis.fetch = original;
  }
});

test('copy checks use the exact immutable or legacy URL and distinguish absence from unavailable status', async () => {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; method?: string; cache?: RequestCache; redirect?: RequestRedirect }> = [];
  let status = 200;
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), method: init?.method, cache: init?.cache, redirect: init?.redirect });
    return new Response(null, { status });
  };
  try {
    for (const suffix of ['', `.${'b'.repeat(32)}`]) {
      const url = `/api/media-preview/test/file/${'a'.repeat(64)}${suffix}.mp4`;
      for (const [code, expected] of [[200, 'available'], [404, 'missing'], [410, 'missing'], [503, 'unavailable']] as const) {
        status = code;
        assert.equal(await checkMediaPreviewCopy(url), expected);
        assert.deepEqual(requests.at(-1), { url, method: 'HEAD', cache: 'no-store', redirect: 'error' });
      }
    }
    const before = requests.length;
    await assert.rejects(checkMediaPreviewCopy('//outside.invalid/copy.mp4'), /unavailable/);
    assert.equal(requests.length, before);
  } finally { globalThis.fetch = original; }
});

test('status parsing bounds streamed bytes and rejects invalid shape while preserving safe messages', async () => {
  const original = globalThis.fetch;
  const ready = { source: 'test.mp4', state: 'ready', videoCodec: 'h264', progress: 100,
    url: `/api/media-preview/test/file/${'a'.repeat(64)}.${'b'.repeat(32)}.mp4` };
  let response = () => new Response(JSON.stringify(ready), { headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async () => response();
  try {
    assert.deepEqual(await requestMediaPreview('test', 'test.mp4', 'GET'), ready);
    for (const value of [null, [], { ...ready, state: 'unknown' }, { ...ready, progress: 101 },
      { ...ready, progress: '100' }, { ...ready, videoCodec: null }, { ...ready, url: '//outside.invalid/copy.mp4' },
      { ...ready, url: undefined }, { ...ready, message: 'x'.repeat(4097) }]) {
      response = () => new Response(JSON.stringify(value));
      await assert.rejects(requestMediaPreview('test', 'test.mp4', 'GET'), /unavailable/);
    }
    let cancelled = false;
    response = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('ខ'.repeat(Math.ceil(MAX_PREVIEW_STATUS_BYTES / 2)))); },
      cancel() { cancelled = true; },
    }));
    await assert.rejects(requestMediaPreview('test', 'test.mp4', 'GET'), /unavailable/);
    assert.equal(cancelled, true);
    response = () => new Response('{"error":"Playback storage is in use. Close another project and try again shortly."}', { status: 409 });
    await assert.rejects(requestMediaPreview('test', 'test.mp4', 'POST'), /Playback storage is in use/);
    response = () => new Response(JSON.stringify({ ...ready, source: 'replaced.mp4' }));
    await assert.rejects(requestMediaPreview('test', 'test.mp4', 'GET'), /The source media changed/);
  } finally { globalThis.fetch = original; }
});
