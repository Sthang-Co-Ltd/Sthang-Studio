import test, { after, afterEach, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter, on, once } from 'node:events';
import { DEFAULT_CAPTION_APPEARANCE } from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-drain-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
const { fontCapabilities } = await import('../apps/server/src/services/caption-renderer.js');
const { parseCaptionPreviewInput, renderCaptionPreview } = await import('../apps/server/src/services/caption-preview.js');
const { persistentPreviewDiagnostics: counters, disposePersistentCaptionPreviews: dispose } = await import('../apps/server/src/services/persistent-caption-preview.js');
const fonts = await fontCapabilities();
const family = fonts.find((face) => face.boldAvailable && face.available)!;
const appearance = { ...DEFAULT_CAPTION_APPEARANCE, fontFamily: family.name, motionPreset: 'rise' as const };
const caps = { source: { displayWidth: 320, displayHeight: 180, rotation: 0 }, subtitlesFilter: true, fonts };
const input = parseCaptionPreviewInput({ captions: [{ text: 'OK', startMs: 0, endMs: 900 }],
  timesMs: [250], resolution: 'source', appearance, focusIndices: [0] });
const render = (projectId: string, signal?: AbortSignal, request = input) => renderCaptionPreview(request, caps, signal, { projectId, mediaIdentity: 'v1' });
const canvas = (size: number) => ({ ...caps, source: { displayWidth: size, displayHeight: size, rotation: 0 } });
const reference = (await renderCaptionPreview(input, caps)).frames[0];
const replies = new Map([['320:180', reference.png]]);
for (const size of [320, 1600]) {
  const { frames } = await renderCaptionPreview({ ...input, captions: [], focusIndices: [], timesMs: [0] }, canvas(size));
  replies.set(`${size}:${size}`, frames[0].png);
}

// The transport cooldown survives worker disposal. Advance the wall-clock
// epoch between cases so a failure cannot route later cases around their worker.
let epoch = 0;
beforeEach((t) => {
  const now = Date.now;
  const offset = epoch++ * 61_000;
  t.mock.method(Date, 'now', () => now() + offset);
});
afterEach(() => dispose());
after(() => fs.rm(root, { recursive: true, force: true }));

// Drive the worker's pipe protocol with native PNGs. The pool, parser, timers,
// ASS writes and subprocess close are real. The companion persistent preview
// suites exercise the real FFmpeg pipe and the FFmpeg abort-to-reuse path.
const seedResponder = `
  const { createInterface } = require('node:readline');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { png, focus } = JSON.parse(line);
    process.stdout.write(Buffer.from(png, 'base64'));
    process.stderr.write('[showinfo@caption_end @ 01] n: 0\\n' +
      (focus ? '[showinfo@focus_end @ 02] n: 0\\n' : ''));
  });
`;
function holdSeeds(t: TestContext) {
  const events = new EventEmitter();
  const seeds = on(events, 'seed', { signal: t.signal });
  const spawn = childProcess.spawn;
  let live = 0;
  let peak = 0;
  const hook = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    if (!args.includes('-reinit_filter')) return spawn(exe, args, options);
    const filter = args[args.indexOf('-filter_complex') + 1];
    const size = /scale=(\d+:\d+),/.exec(filter)?.[1];
    const png = size && replies.get(size);
    assert.ok(png, `Unexpected worker canvas: ${size}`);
    const packet = JSON.stringify({ png, focus: filter.includes('showinfo@focus_end') }) + '\n';
    const child = spawn(process.execPath, ['-e', seedResponder], options);
    live++;
    peak = Math.max(live, peak);
    child.once('close', () => live--);
    const write = child.stdin!.write.bind(child.stdin);
    child.stdin!.write = () => {
      events.emit('seed', { child, send: () => write(packet) });
      return true;
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(async () => { await seeds.return!(); hook.mock.restore(); syncBuiltinESMExports(); });
  return {
    next: async () => (await seeds.next()).value![0] as { child: childProcess.ChildProcess; send(): void },
    peak: () => peak,
  };
}

for (const atCapacity of [false, true]) {
  test(`same-key drain handoff at ${atCapacity ? 'two active renders' : 'one active render'} preserves the process`, { timeout: 15_000 }, async (t) => {
    const seeds = holdSeeds(t);
    const before = counters();
    const controller = new AbortController();
    const old = assert.rejects(render('same', controller.signal), /abort/i);
    const first = await seeds.next();
    const other = atCapacity ? render('other') : undefined;
    const held = other && await seeds.next();
    controller.abort();
    await old;
    const next = render('same');
    if (atCapacity) {
      await assert.rejects(render('unrelated'), /preview is busy/);
      await assert.rejects(renderCaptionPreview(input, caps), /preview is busy/);
    }
    first.send();
    const retry = await seeds.next();
    assert.equal(retry.child, first.child);
    retry.send();
    held?.send();
    await Promise.all([next, other]);
    assert.equal(counters().starts - before.starts, atCapacity ? 2 : 1);
    assert.equal(counters().fallbacks, before.fallbacks);
    assert.equal(counters().drainKills, before.drainKills);
    assert.equal(counters().drains - before.drains, 1);
  });
}

test('an aborted waiter releases its claim and an unrelated request evicts only that orphan after process close', { timeout: 15_000 }, async (t) => {
  const seeds = holdSeeds(t);
  const before = counters();
  const a = new AbortController();
  const b = new AbortController();
  const first = assert.rejects(render('a', a.signal), /abort/i);
  const heldA = await seeds.next();
  const second = assert.rejects(render('b', b.signal), /abort/i);
  const heldB = await seeds.next();
  a.abort(); b.abort();
  await Promise.all([first, second]);
  const sameA = render('a');
  const waiter = new AbortController();
  const abandoned = assert.rejects(render('b', waiter.signal), /abort/i);
  waiter.abort(); await abandoned;
  const closed = once(heldB.child, 'close');
  const different = render('c');
  await closed;
  const fresh = await seeds.next();
  assert.notEqual(fresh.child, heldA.child);
  assert.equal(seeds.peak(), 2);
  fresh.send();
  heldA.send();
  const inherited = await seeds.next();
  assert.equal(inherited.child, heldA.child);
  inherited.send();
  await Promise.all([sameA, different]);
  assert.equal(counters().starts - before.starts, 3);
  assert.equal(counters().fallbacks, before.fallbacks);
});

test('a partial PNG expires at the drain ceiling and a fresh request immediately starts a new worker', { timeout: 10_000 }, async (t) => {
  const seeds = holdSeeds(t);
  const before = counters();
  const controller = new AbortController();
  const old = assert.rejects(render('deadline', controller.signal), /abort/i);
  const held = await seeds.next();
  held.child.stdout!.emit('data', Buffer.from([137, 80, 78, 71]));
  const closed = once(held.child, 'close');
  const elapsed = performance.now();
  controller.abort(); await old; await closed;
  assert.ok(performance.now() - elapsed >= 950);
  const retry = render('deadline');
  (await seeds.next()).send();
  await retry;
  assert.equal(counters().drainKills - before.drainKills, 1);
  assert.equal(counters().fallbacks, before.fallbacks);
  assert.equal(counters().starts - before.starts, 2);
  assert.ok(counters().lastDrainMs >= 950 && counters().maxDrainMs >= counters().lastDrainMs);
});

test('a complete PNG with a missing focus end marker expires without transport fallback', { timeout: 15_000 }, async (t) => {
  const png = Buffer.from(reference.png, 'base64');
  const seeds = holdSeeds(t);
  const before = counters();
  const controller = new AbortController();
  const old = assert.rejects(render('markers', controller.signal), /abort/i);
  const held = await seeds.next();
  controller.abort(); await old;
  const closed = once(held.child, 'close');
  held.child.stdout!.emit('data', png);
  held.child.stderr!.emit('data', Buffer.from('[showinfo@caption_end @ 01] n: 0\n'));
  await closed;
  assert.equal(counters().drainKills - before.drainKills, 1);
  assert.equal(counters().fallbacks, before.fallbacks);
});

test('each seed gets a new watchdog with its own pixel-dependent timeout', { timeout: 20_000 }, async (t) => {
  const seeds = holdSeeds(t);
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const timers: Array<{ delay: number; handle: ReturnType<typeof setTimeout> }> = [];
  const cleared = new Set<ReturnType<typeof setTimeout>>();
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    const handle = set(fn, delay, ...args);
    if (delay === 5000 || delay === 10_000) timers.push({ delay, handle });
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => { cleared.add(handle); clear(handle); });
  for (const [size, expected] of [[320, 5000], [1600, 10_000]]) {
    const rendering = renderCaptionPreview({ ...input, captions: [], focusIndices: [], timesMs: [0, 1] }, canvas(size),
      undefined, { projectId: 'watchdog', mediaIdentity: String(size) });
    const first = await seeds.next();
    const initial = timers.at(-1)!;
    assert.equal(initial.delay, expected);
    first.send();
    const second = await seeds.next();
    const renewed = timers.at(-1)!;
    assert.equal(renewed.delay, expected);
    assert.notEqual(initial.handle, renewed.handle);
    assert.ok(cleared.has(initial.handle));
    second.send(); await rendering;
    assert.ok(cleared.has(renewed.handle));
  }
});

test('both ASS writes settle before the worker and its admission slot become reusable', { timeout: 15_000 }, async (t) => {
  const seeds = holdSeeds(t);
  const warm = render('writes');
  (await seeds.next()).send(); await warm;
  const before = counters();
  const other = render('other');
  const held = await seeds.next();
  const writing = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const write = fs.writeFile.bind(fs);
  const hook = t.mock.method(fs, 'writeFile', async (file, data, options) => {
    if (path.basename(String(file)) === 'captions.ass') throw new Error('first write failed');
    if (path.basename(String(file)) === 'focus.ass') { writing.resolve(); await gate.promise; }
    return write(file, data, options);
  });
  const client = new AbortController();
  const changed = { ...input, captions: [{ ...input.captions[0], text: 'Changed' }] };
  const failed = assert.rejects(render('writes', client.signal, changed), /first write failed/);
  try {
    await writing.promise;
    client.abort();
    await assert.rejects(render('writes'), /preview is busy/);
  } finally {
    gate.resolve();
    hook.mock.restore();
  }
  await failed;
  const next = render('writes', undefined, changed);
  (await seeds.next()).send(); held.send();
  await Promise.all([next, other]);
  assert.equal(counters().starts - before.starts, 1, 'only the unrelated worker started');
  assert.equal(counters().fallbacks, before.fallbacks);
});

test('layout rejection preserves a healthy worker and ten alternating review masks share two motion workers', async () => {
  const before = counters();
  await render('review');
  await assert.rejects(render('review', undefined, { ...input, captions: [{ ...input.captions[0], text: 'x'.repeat(4097) }] }),
    { code: 'CAPTION_OVERFLOW' });
  assert.equal(counters().workers, 1);
  for (let index = 0; index < 10; index++) {
    const focusIndices = index % 2 ? [0] : [];
    const result = await render('review', undefined, { ...input, focusIndices });
    assert.equal(Boolean(result.frames[0].focusBounds), Boolean(focusIndices.length));
  }
  assert.equal(counters().starts - before.starts, 2);
  assert.equal(counters().fallbacks, before.fallbacks);
});
