import test, { after, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  applyCaptionLook, buildCaptionWordTiming, DEFAULT_CAPTION_APPEARANCE,
  type CaptionAppearance, type CaptionPreviewFrame,
} from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-resting-preview-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
const { config } = await import('../apps/server/src/config.js');
const { fontCapabilities } = await import('../apps/server/src/services/caption-renderer.js');
const { CaptionOverflowError } = await import('../apps/server/src/services/caption-overflow.js');
const { parseCaptionPreviewInput, renderCaptionPreview, renderCaptionPreviewStream } = await import('../apps/server/src/services/caption-preview.js');
const { disposePersistentCaptionPreviews, persistentPreviewDiagnostics } = await import('../apps/server/src/services/persistent-caption-preview.js');

afterEach(() => disposePersistentCaptionPreviews());
after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const fonts = await fontCapabilities();
const family = process.platform === 'win32' ? 'Khmer UI' : 'Noto Sans Khmer';
const font = fonts.find((item) => item.name === family && item.available) ?? fonts.find((item) => item.available);
assert.ok(font, 'Native resting preview tests require a local Khmer font.');
const capabilities = { subtitlesFilter: true, fonts, source: { displayWidth: 360, displayHeight: 640, rotation: 0 } };
const appearance = { ...DEFAULT_CAPTION_APPEARANCE, fontFamily: font.name, bold: false };
const wordCue = { id: 'cue', text: 'ខ្មែរ two', startMs: 100, endMs: 740 };
const wordTiming = buildCaptionWordTiming(wordCue, [
  { id: 'one', text: 'ខ្មែរ', startMs: 100, endMs: 400, spaceBefore: false, timingSource: 'stt' },
  { id: 'two', text: 'two', startMs: 400, endMs: 700, spaceBefore: true, timingSource: 'stt' },
]);
assert.ok(wordTiming);
const body = { captions: [{ ...wordCue, wordTiming }], timesMs: [100, 400], resolution: 'source', focusIndices: [0], appearance };
const scope = (projectId: string) => ({ projectId, mediaIdentity: 'synthetic-portrait' });
type StreamEvent = Parameters<Parameters<typeof renderCaptionPreviewStream>[4]>[0];

function decodedFrames(frames: CaptionPreviewFrame[]) {
  return frames.map(({ atMs, png, bounds, focusBounds }) => {
    const pixels = execFileSync(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-threads', '1', 'pipe:1',
    ], { input: Buffer.from(png, 'base64'), maxBuffer: 2_000_000, windowsHide: true, timeout: 30_000 });
    assert.equal(pixels.length, 360 * 640 * 4);
    assert.ok(bounds && focusBounds);
    return { atMs, bounds, focusBounds, rgba: createHash('sha256').update(pixels).digest('hex') };
  });
}

async function streamFrames(input: unknown, projectId: string) {
  const events: StreamEvent[] = [];
  await renderCaptionPreviewStream(parseCaptionPreviewInput(input, true), capabilities, {}, scope(projectId), (event) => events.push(event));
  assert.equal(events[0]?.type, 'meta');
  assert.equal(events.at(-1)?.type, 'done');
  return events.flatMap((event) => event.type === 'frame' ? [event] : []);
}

const presets = ['fade', 'rise', 'soft-pop'] as const;
for (const [label, style] of [
  ['Default', appearance],
  ['Background', applyCaptionLook(appearance, 'solid-box')],
  ['Glow', applyCaptionLook(appearance, 'soft-glow')],
  ['word highlight', { ...appearance, highlightMode: 'word' }],
] as const satisfies ReadonlyArray<readonly [string, CaptionAppearance]>) {
  test(`Resting ${label} pixels and bounds match None on JSON, the persistent worker and NDJSON`, async () => {
    const request = { ...body, appearance: style };
    const expected = decodedFrames((await renderCaptionPreview(parseCaptionPreviewInput(request), capabilities)).frames);
    if (style.highlightMode === 'word') assert.notEqual(expected[0].rgba, expected[1].rgba);
    const before = persistentPreviewDiagnostics();
    for (const motionPreset of presets) {
      const resting = { ...request, paint: 'resting', appearance: { ...style, motionPreset } };
      const parsed = parseCaptionPreviewInput(resting);
      const json = await renderCaptionPreview(parsed, capabilities);
      assert.deepEqual(decodedFrames(json.frames), expected, `${motionPreset} JSON`);
      const persistent = await renderCaptionPreview(parsed, capabilities, undefined, scope(label));
      assert.deepEqual(decodedFrames(persistent.frames), expected, `${motionPreset} persistent JSON`);
      assert.deepEqual(decodedFrames(await streamFrames(resting, label)), expected, `${motionPreset} NDJSON`);
    }
    assert.equal(persistentPreviewDiagnostics().frames - before.frames, presets.length * request.timesMs.length);
    assert.equal(persistentPreviewDiagnostics().fallbacks, before.fallbacks);
  });
}

function observePaintProcesses(t: TestContext) {
  const spawn = childProcess.spawn;
  const paints: string[][] = [];
  const hook = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    if (args.includes('image2pipe') && args.includes('pipe:1')) paints.push(args);
    return spawn(exe, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  return paints;
}

test('NDJSON reuses resting PNG paint across authored presets', async (t) => {
  const paints = observePaintProcesses(t);
  const resting = { ...body, paint: 'resting' };
  const fade = await streamFrames({ ...resting, appearance: { ...appearance, motionPreset: 'fade' } }, 'shared-pngs');
  assert.equal(paints.length, 1);
  const rise = await streamFrames({ ...resting, appearance: { ...appearance, motionPreset: 'rise' } }, 'shared-pngs');
  assert.deepEqual(rise, fade);
  assert.equal(paints.length, 1, 'Rise started zero additional PNG renders');
});

const isOverflow = (error: unknown) => error instanceof CaptionOverflowError && error.code === 'CAPTION_OVERFLOW' && error.kind === 'overflow';
async function findRiseOverflowFixture() {
  // Use ordinary exact native requests outside the cache scopes under test.
  // The installed font and rasterizer, not the OS alone, determine mark depth.
  async function fitsExactly(candidate: { captions: (typeof wordCue)[]; appearance: CaptionAppearance }, motionPreset: 'none' | 'rise') {
    try {
      const result = await renderCaptionPreview(parseCaptionPreviewInput({
        ...body, ...candidate, timesMs: [100], paint: 'exact',
        appearance: { ...candidate.appearance, motionPreset },
      }), capabilities);
      assert.ok(result.frames[0]?.bounds);
      return true;
    } catch (error) {
      if (isOverflow(error)) return false;
      throw error;
    }
  }
  const preferredCount = process.platform === 'win32' ? 3 : 4;
  for (const positionBottomPct of [4, 3, 5, 6, 7, 8]) {
    for (const markCount of new Set([preferredCount, 4, 3, 2, 5, 6])) {
      const candidate = {
        captions: [{ ...wordCue, text: 'g' + '\u0329'.repeat(markCount) }],
        appearance: { ...appearance, positionBottomPct, outlineWidth1080: 0, shadowWidth1080: 0, fontSize1080: 88 },
      };
      if (await fitsExactly(candidate, 'none') && !await fitsExactly(candidate, 'rise')) return candidate;
    }
  }
  assert.fail(`No fixture fit without Motion and overflowed with exact Rise (${font.name}).`);
}
let riseOverflowFixture: ReturnType<typeof findRiseOverflowFixture> | undefined;

async function overflowInput(motionPreset: 'none' | 'fade' | 'rise') {
  const fixture = await (riseOverflowFixture ??= findRiseOverflowFixture());
  return {
    ...body, ...fixture, timesMs: [100], paint: 'resting',
    appearance: { ...fixture.appearance, motionPreset },
  };
}

test('Resting paint rejects authored Rise overflow on JSON and NDJSON even though None fits', async () => {
  const none = await renderCaptionPreview(parseCaptionPreviewInput(await overflowInput('none')), capabilities);
  assert.ok(none.frames[0]?.bounds);
  const rise = parseCaptionPreviewInput(await overflowInput('rise'));
  await assert.rejects(renderCaptionPreview(rise, capabilities), isOverflow);
  await assert.rejects(renderCaptionPreview(rise, capabilities, undefined, scope('rise-overflow-worker')), isOverflow);

  const events: StreamEvent[] = [];
  await assert.rejects(renderCaptionPreviewStream(rise, capabilities, {}, scope('rise-overflow-stream'), (event) => events.push(event)), isOverflow);
  assert.deepEqual(events, []);
});

test('A resting PNG cached for Fade cannot bypass the next request’s authored Rise validation', async (t) => {
  const fadeInput = await overflowInput('fade');
  const paints = observePaintProcesses(t);
  const projectId = 'resting-overflow-cache';
  const fade = await streamFrames(fadeInput, projectId);
  assert.ok(fade[0]?.bounds);
  assert.equal(paints.length, 1);
  const events: StreamEvent[] = [];
  const rise = parseCaptionPreviewInput(await overflowInput('rise'), true);
  await assert.rejects(renderCaptionPreviewStream(rise, capabilities, {}, scope(projectId), (event) => events.push(event)), isOverflow);
  assert.deepEqual(events, []);
  assert.equal(paints.length, 1, 'validation rejected without re-rendering the cached PNG');
});

test('Preview paint defaults to exact and rejects invalid values for either transport', () => {
  for (const streaming of [false, true]) {
    assert.equal(parseCaptionPreviewInput(body, streaming).paint, 'exact');
    assert.equal(parseCaptionPreviewInput({ ...body, paint: 'exact' }, streaming).paint, 'exact');
    assert.equal(parseCaptionPreviewInput({ ...body, paint: 'resting' }, streaming).paint, 'resting');
    for (const paint of ['none', '', null, 1, {}]) {
      assert.throws(() => parseCaptionPreviewInput({ ...body, paint }, streaming), /Invalid caption preview paint/);
    }
  }
});
