import assert from 'node:assert/strict';
import childProcess, { execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test, { after } from 'node:test';
import {
  buildCaptionWordTiming, DEFAULT_CAPTION_APPEARANCE, type CaptionAppearance, type CaptionLayerFrameRate,
  type CaptionProject, type CaptionSegment,
} from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-caption-layer-native-'));
after(() => fs.rm(root, { recursive: true, force: true }));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
const { config } = await import('../apps/server/src/config.js');
const { buildAssDocument, buildAssCaptionFilter, fontCapabilities, prepareCaptionFonts } = await import('../apps/server/src/services/caption-renderer.js');
const { planCaptionLayerTimeline } = await import('../apps/server/src/services/caption-layer-plan.js');
const { previewFilter, probeSetparamsAlphaMode } = await import('../apps/server/src/services/preview-filter.js');
const { renderCaptionLayerPngs, captionLayerPngPath } = await import('../apps/server/src/services/caption-layer-render.js');
const { assembleCaptionLayerMov, verifyCaptionLayerMov } = await import('../apps/server/src/services/caption-layer-mux.js');
const { renderCaptionLayer } = await import('../apps/server/src/services/caption-layer-export.js');
const font = (await fontCapabilities()).find((candidate) => candidate.available);
assert.ok(font, 'Native caption-layer tests require a supported local Khmer font.');
const width = 321;
const height = 181;
const appearance: CaptionAppearance = {
  ...DEFAULT_CAPTION_APPEARANCE,
  fontFamily: font.name,
  bold: false,
  fontSize1080: 104,
  positionBottomPct: 18,
  outlineWidth1080: 2,
  shadowWidth1080: 0,
  glowEnabled: true,
  glowColor: '#D7FF4F',
  glowWidth1080: 8,
  glowOpacity: 0.55,
  backgroundEnabled: true,
  backgroundColor: '#000000',
  backgroundOpacity: 0.58,
  backgroundPadding1080: 37,
  motionPreset: 'rise',
  motionDurationMs: 240,
  highlightMode: 'word',
  highlightColor: '#FFD449',
};
const first: CaptionSegment = { id: 'first', text: 'ខ្មែរកម្ពុជា', startMs: 100, endMs: 810 };
const wordTiming = buildCaptionWordTiming(first, [
  { id: 'khmer', text: 'ខ្មែរ', startMs: 180, endMs: 420, spaceBefore: false, timingSource: 'stt' },
  { id: 'cambodia', text: 'កម្ពុជា', startMs: 450, endMs: 720, spaceBefore: false, timingSource: 'stt' },
]);
assert.ok(wordTiming);
const captions: CaptionSegment[] = [
  { ...first, wordTiming },
  { id: 'second', text: 'សួស្តី', startMs: 890, endMs: 1370 },
];
const durationMs = 1500;
const document = buildAssDocument(captions, appearance, width, height);
const fontDirectory = await prepareCaptionFonts(root, appearance);
const alphaMode = await probeSetparamsAlphaMode();
const operation = { signal: new AbortController().signal };

function ffmpeg(args: string[]) {
  return execFileSync(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
    windowsHide: true, timeout: 45_000, maxBuffer: 32 * 1024 * 1024,
  });
}

function ffprobe(args: string[]) {
  return JSON.parse(execFileSync(config.ffprobePath, ['-v', 'error', ...args, '-of', 'json'], {
    windowsHide: true, timeout: 15_000,
  }).toString());
}

function hashes(output: Buffer) {
  return output.toString().split(/\r?\n/).filter((line) => /^\s*0,/.test(line)).map((line) => line.split(',').at(-1)!.trim());
}

function rgbaSource(rate: CaptionLayerFrameRate, color: string = 'black') {
  return `color=c=${color}:s=${width}x${height}:r=${rate.num}/${rate.den},format=rgba`;
}

async function renderFixture(ass: string, duration: number, rate: CaptionLayerFrameRate) {
  const workDir = await fs.mkdtemp(path.join(root, 'fixture-'));
  await fs.writeFile(path.join(workDir, 'captions.ass'), ass);
  const plan = planCaptionLayerTimeline(ass, duration, rate);
  const pngDir = await renderCaptionLayerPngs({ plan, width, height, workDir, fontDirectory }, operation);
  return { workDir, plan, pngDir, partialPath: path.join(workDir, 'layer.mov'), width, height, rate };
}

function nativeTimeline({ workDir, plan, rate }: Awaited<ReturnType<typeof renderFixture>>) {
  // Sample inside each integer millisecond so native rounding at an exact boundary
  // cannot shift libass a millisecond earlier than the rational frame clock.
  const clock = `settb=1/2000,setpts='2*floor(N*${rate.den}*1000/${rate.num})+1'`;
  return hashes(ffmpeg([
    '-f', 'lavfi', '-i', rgbaSource(rate),
    '-filter_complex', previewFilter(clock, workDir, fontDirectory, false, alphaMode, true),
    '-map', '[png]', '-frames:v', String(plan.frameCount), '-fps_mode', 'passthrough',
    '-threads:v', '1', '-c:v', 'rawvideo', '-pix_fmt', 'rgba', '-f', 'framemd5', '-',
  ]));
}

function rgbaFrame(pngPath: string) {
  return ffmpeg(['-i', pngPath, '-frames:v', '1', '-threads:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-']);
}

test('N1: every unique PNG is bit-exact with the real-time native preview filter', async () => {
  const fixture = await renderFixture(document, durationMs, { num: 30000, den: 1001 });
  const native = nativeTimeline(fixture);
  assert.equal(native.length, fixture.plan.frameCount);
  assert.ok(fixture.plan.uniquePaints.length >= 8);
  assert.ok(/Dialogue: .*?,Glow,/.test(document), 'The fixture must compile a Glow layer.');
  assert.ok(/\\1c&H49D4FF&/.test(document), 'The fixture must compile active word highlight paint.');
  const expected: string[] = [];
  let frame = 0;
  for (const { slotIndex, count } of fixture.plan.runs) {
    expected[slotIndex] ??= native[frame];
    frame += count;
  }
  const actual = hashes(ffmpeg([
    '-start_number', '0', '-i', path.join(fixture.pngDir, '%06d.png'),
    '-threads:v', '1', '-c:v', 'rawvideo', '-pix_fmt', 'rgba', '-f', 'framemd5', '-',
  ]));
  assert.equal(actual.length, fixture.plan.uniquePaints.length);
  assert.deepEqual(actual, expected);
});

test('N2/N3: straight alpha composites over black, white and gray without dark halos', async () => {
  const fixture = await renderFixture(document, durationMs, { num: 25, den: 1 });
  const n = 13; // 520 ms, during the second highlighted Khmer word.
  const slots = fixture.plan.runs.flatMap((run) => Array<number>(run.count).fill(run.slotIndex));
  const straight = rgbaFrame(captionLayerPngPath(fixture.pngDir, slots[n]));
  const ass = buildAssCaptionFilter(path.join(fixture.workDir, 'captions.ass'), fontDirectory);
  let boxPixels = 0;
  for (let offset = 0; offset < straight.length; offset += 4) {
    if (straight[offset] === 0 && straight[offset + 1] === 0 && straight[offset + 2] === 0
      && Math.abs(straight[offset + 3] - 148) <= 1) boxPixels += 1;
  }
  assert.ok(boxPixels > 20, 'The black caption box must keep its configured 58% coverage.');
  for (const matte of [0, 255, 128]) {
    const color = `0x${matte.toString(16).padStart(2, '0').repeat(3)}`;
    const burned = ffmpeg([
      '-f', 'lavfi', '-i', rgbaSource(fixture.rate, color),
      '-vf', `settb=1/1000,setpts=${n * 40 + 1},${ass}`,
      '-frames:v', '1', '-threads:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
    ]);
    assert.equal(burned.length, straight.length);
    let maximumError = 0;
    for (let offset = 0; offset < straight.length; offset += 4) {
      const alpha = straight[offset + 3] / 255;
      for (let channel = 0; channel < 3; channel += 1) {
        const composite = Math.round(straight[offset + channel] * alpha + matte * (1 - alpha));
        maximumError = Math.max(maximumError, Math.abs(composite - burned[offset + channel]));
      }
    }
    assert.ok(maximumError <= 6, `Maximum channel error on matte ${matte} was ${maximumError}/255`);
  }
});

for (const rate of [{ num: 30000, den: 1001 }, { num: 25, den: 1 }, { num: 30, den: 1 }]) {
  test(`N4/N5: ${rate.num}/${rate.den} decoded timeline, PNG depth, packet hashes and silent CFR track`, async () => {
    const exactBoundary = rate.num === 30;
    const ass = exactBoundary
      ? buildAssDocument([{ ...first, startMs: 6900, endMs: 7060 }], { ...appearance, motionPreset: 'none' }, width, height)
      : document;
    const fixture = await renderFixture(ass, exactBoundary ? 7120 : durationMs, rate);
    const packetHashes = await assembleCaptionLayerMov(fixture, operation);
    await verifyCaptionLayerMov({ ...fixture, packetHashes }, operation);
    const expected = nativeTimeline(fixture);
    const decoded = hashes(ffmpeg([
      '-i', fixture.partialPath, '-map', '0:v:0', '-threads:v', '1', '-c:v', 'rawvideo', '-pix_fmt', 'rgba', '-f', 'framemd5', '-',
    ]));
    assert.equal(decoded.length, fixture.plan.frameCount);
    assert.deepEqual(decoded, expected);
    if (exactBoundary) {
      assert.equal(decoded[206], decoded[0]);
      assert.notEqual(decoded[207], decoded[0]);
    }
  });
}

test('N4/N5: a one-frame, all-transparent 24000/1001 layer retains its exact track rate', async () => {
  const fixture = await renderFixture(document, 40, { num: 24000, den: 1001 });
  assert.equal(fixture.plan.frameCount, 1);
  assert.deepEqual(fixture.plan.uniquePaints, ['']);
  const packetHashes = await assembleCaptionLayerMov(fixture, operation);
  await verifyCaptionLayerMov({ ...fixture, packetHashes }, operation);
  assert.ok(rgbaFrame(captionLayerPngPath(fixture.pngDir, 0)).every((value) => value === 0));
});

let project: CaptionProject;
async function hdrProject() {
  if (project) return project;
  await fs.mkdir(config.uploadDir, { recursive: true });
  const raw = path.join(root, 'hdr-unrotated.mov');
  const filename = 'synthetic-hdr.mov';
  const source = path.join(config.uploadDir, filename);
  ffmpeg([
    '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=25:d=1.52,format=yuv444p10le`,
    '-f', 'lavfi', '-i', 'anullsrc=d=1.52', '-vf', 'setsar=5/3', '-c:v', 'libx264', '-threads:v', '2',
    '-color_trc', 'smpte2084', '-color_primaries', 'bt2020', '-colorspace', 'bt2020nc', '-c:a', 'pcm_s16le', raw,
  ]);
  ffmpeg([
    '-display_rotation', '90', '-i', raw, '-map', '0', '-c', 'copy',
    // Set HDR metadata in the stream so older MOV muxers cannot drop it with the color atom.
    '-bsf:v', 'h264_metadata=colour_primaries=9:transfer_characteristics=16:matrix_coefficients=9', source,
  ]);
  project = {
    id: 'synthetic-caption-layer', title: 'Synthetic caption layer', mode: 'phrase', transcript: null,
    createdAt: '2026-01-01', updatedAt: '2026-01-01', captions,
    media: { filename, originalName: filename, mimeType: 'video/quicktime', size: (await fs.stat(source)).size, url: `/media/${filename}` },
  };
  return project;
}

test('N6: cancellation kills every native render worker and removes all scratch files', { timeout: 30_000 }, async (t) => {
  const source = await hdrProject();
  const expectedWorkers = os.freemem() >= 3 * 1024 ** 3 ? 2 : 1;
  const workers: ChildProcess[] = [];
  const closedAt: number[] = [];
  let requestedAt = Infinity;
  const spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, 'spawn', (command: string, args: string[], options: childProcess.SpawnOptions) => {
    const child = spawn(command, args, options);
    if (args.includes('image2') && args.includes('-start_number')) {
      workers.push(child);
      child.once('close', () => closedAt.push(performance.now()));
      if (workers.length === expectedWorkers) requestedAt = performance.now();
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(renderCaptionLayer(source, captions, appearance, {
    shouldCancel: () => Number.isFinite(requestedAt),
    beforePublish: async () => assert.fail('Cancellation reached publication.'),
  }), /caption layer export cancelled/i);
  assert.equal(workers.length, expectedWorkers);
  assert.equal(closedAt.length, expectedWorkers);
  assert.ok(closedAt.every((closed) => closed - requestedAt < 2000));
  assert.deepEqual(await fs.readdir(path.join(config.exportDir, '.working')), []);
  assert.deepEqual(await fs.readdir(config.exportDir), ['.working']);
});

test('N6: cancelling during mux removes the partial movie', async () => {
  const fixture = await renderFixture(document, durationMs, { num: 25, den: 1 });
  const abort = new AbortController();
  const cancelled = new Error('Cancelled during MOV assembly.');
  await assert.rejects(assembleCaptionLayerMov(fixture, {
    signal: abort.signal,
    onProgress: (progress) => {
      if (progress > 88) abort.abort(cancelled);
    },
  }), cancelled);
  await assert.rejects(fs.stat(fixture.partialPath), { code: 'ENOENT' });
});

test('N7: a corrupted PNG packet fails verification even when MOV metadata is intact', async () => {
  const fixture = await renderFixture(document, durationMs, { num: 25, den: 1 });
  const packetHashes = await assembleCaptionLayerMov(fixture, operation);
  await verifyCaptionLayerMov({ ...fixture, packetHashes }, operation);
  const { packets } = ffprobe(['-select_streams', 'v:0', '-show_packets', '-show_entries', 'packet=pos,size', fixture.partialPath]);
  const { pos, size } = packets[7];
  const file = await fs.open(fixture.partialPath, 'r+');
  try {
    const png = Buffer.alloc(Number(size));
    await file.read(png, 0, png.length, Number(pos));
    const data = png.indexOf('IDAT') + 4;
    assert.ok(data >= 8 && data < png.length);
    await file.write(Buffer.from([png[data] ^ 1]), 0, 1, Number(pos) + data);
  } finally {
    await file.close();
  }
  await assert.rejects(verifyCaptionLayerMov({ ...fixture, packetHashes }, operation), /PNG packet 8 differs/);
});

test('N8: an HDR source exports a caption-only layer with exact rotated odd SAR geometry', async () => {
  const source = await hdrProject();
  const metadata = ffprobe([
    '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer,sample_aspect_ratio:stream_side_data=rotation',
    path.join(config.uploadDir, source.media.filename),
  ]).streams[0];
  assert.equal(metadata.color_transfer, 'smpte2084');
  assert.equal(metadata.sample_aspect_ratio, '5:3');
  assert.equal(metadata.side_data_list[0].rotation, 90);
  let receipt: { file: string; sha256: string } | undefined;
  const originalName = `synthetic-hdr-${'a'.repeat(65)}𠀀𠀁.mov`;
  const result = await renderCaptionLayer({ ...source, media: { ...source.media, originalName } }, captions, appearance, {
    beforePublish: async ({ filename }, sha256) => {
      const file = path.join(config.exportDir, filename);
      await assert.rejects(fs.stat(file), { code: 'ENOENT' });
      receipt = { file, sha256 };
    },
  });
  assert.equal(result.width, 181);
  assert.equal(result.height, 535);
  assert.equal(result.frameCount, 38);
  assert.equal(result.frameRate, 25);
  assert.equal(result.durationMs, 1520);
  assert.equal(result.codec, 'png');
  assert.equal(result.container, 'mov');
  assert.match(result.filename, /^synthetic-hdr-a{65}𠀀-caption-layer-.*\.mov$/u);
  assert.ok(receipt);
  const bytes = await fs.readFile(receipt.file);
  assert.equal(bytes.length, result.sizeBytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.sha256);
  assert.deepEqual(await fs.readdir(path.join(config.exportDir, '.working')), []);
  assert.deepEqual(ffprobe(['-show_entries', 'stream=codec_type,pix_fmt', receipt.file]).streams,
    [{ codec_type: 'video', pix_fmt: 'rgba' }]);
});

test('N9: same-rate 302-frame source does not gain a transparent tail frame', async () => {
  await fs.mkdir(config.uploadDir, { recursive: true });
  const filename = 'same-rate-302.mp4';
  const sourcePath = path.join(config.uploadDir, filename);
  ffmpeg([
    '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30000/1001',
    '-frames:v', '302', '-c:v', 'libx264', '-threads:v', '2', sourcePath,
  ]);
  const stream = (filename: string) => ffprobe(['-select_streams', 'v:0', '-show_entries',
    'stream=nb_frames,avg_frame_rate,duration_ts,time_base', filename]).streams[0];
  const input = stream(sourcePath);
  assert.equal(input.nb_frames, '302');
  assert.equal(input.avg_frame_rate, '30000/1001');
  const base = await hdrProject();
  const source = { ...base, media: { filename, originalName: filename, mimeType: 'video/mp4',
    size: (await fs.stat(sourcePath)).size, url: `/media/${filename}` } };
  const result = await renderCaptionLayer(source, captions, appearance);
  const output = stream(path.join(config.exportDir, result.filename));
  assert.equal(result.frameCount, 302);
  assert.equal(output.nb_frames, input.nb_frames);
  assert.equal(output.avg_frame_rate, input.avg_frame_rate);
  const [srcNum, srcDen] = input.time_base.split('/').map(BigInt);
  const [dstNum, dstDen] = output.time_base.split('/').map(BigInt);
  assert.equal(BigInt(input.duration_ts) * srcNum * dstDen, BigInt(output.duration_ts) * dstNum * srcDen);
});

test('N10: low disk space stops caption PNG rendering before the first frame', async (t) => {
  const scratch = await fs.mkdtemp(path.join(root, 'low-space-'));
  t.mock.method(fs, 'statfs', async () => ({ bavail: 1024, bsize: 4096 }));
  const plan = planCaptionLayerTimeline(document, durationMs, { num: 25, den: 1 });
  await assert.rejects(renderCaptionLayerPngs({ plan, width, height, workDir: scratch, fontDirectory }, operation),
    /Not enough free disk space to render/);
  assert.deepEqual(await fs.readdir(path.join(scratch, 'png')), []);
});

test('N11: a constrained temporary volume is checked again between PNG batches', async (t) => {
  const scratch = await fs.mkdtemp(path.join(root, 'disk-batch-'));
  let checks = 0;
  const roomForOne = 256 * 1024 ** 2 + width * height * 8 + 1024 ** 2;
  t.mock.method(fs, 'statfs', async () => ({ bavail: ++checks <= 2 ? roomForOne : 0, bsize: 1 }));
  const plan = planCaptionLayerTimeline(document, durationMs, { num: 25, den: 1 });
  assert.ok(plan.uniquePaints.length > 1);
  await assert.rejects(renderCaptionLayerPngs({ plan, width, height, workDir: scratch, fontDirectory }, operation),
    /Not enough free disk space to render/);
  assert.deepEqual(await fs.readdir(path.join(scratch, 'png')), ['000000.png']);
});
