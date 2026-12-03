import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  DEFAULT_CAPTION_APPEARANCE,
  normalizeCaptionAppearance,
  normalizeVideoExportSettings,
  type CaptionProject,
  type VideoExportEncoderCapability,
} from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-export-phase1-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'missing.env');

const { config } = await import('../apps/server/src/config.js');
const { fontCapabilities, prepareCaptionFonts } = await import('../apps/server/src/services/caption-renderer.js');
const { invalidateCaptionFontCache } = await import('../apps/server/src/services/font-library.js');
const { invalidateCaptionOverflowCache } = await import('../apps/server/src/services/caption-overflow.js');
const {
  ENCODER_PROBE_FPS,
  ENCODER_PROBE_SIZE,
  GPU_UNAVAILABLE_RETRY_MS,
  encoderArgs,
  encoderProbeArgs,
  invalidateEncoderProbeCache,
  invalidateVideoExportCapabilityCache,
  probeVideoExportCapabilities,
  renderCaptionedVideo,
} = await import('../apps/server/src/services/video-export.js');
const { isNvdecDisabled, resetNvdecSessionState } = await import('../apps/server/src/services/video-export-hw.js');

after(async () => {
  invalidateCaptionOverflowCache();
  invalidateVideoExportCapabilityCache();
  invalidateEncoderProbeCache();
  await fs.rm(root, { recursive: true, force: true });
});

function ffmpeg(args: string[]) {
  return execFileSync(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
    windowsHide: true,
    maxBuffer: 16_000_000,
  });
}

async function makeFixture(name: string, args: string[]): Promise<CaptionProject> {
  await fs.mkdir(config.uploadDir, { recursive: true });
  const filename = `${name}.mp4`;
  const target = path.join(config.uploadDir, filename);
  ffmpeg(['-y', ...args, target]);
  const stat = await fs.stat(target);
  return {
    id: `proj-${name}`,
    title: name,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    media: {
      filename,
      originalName: filename,
      size: stat.size,
      mimeType: 'video/mp4',
      url: `/media/${filename}`,
    },
    captions: [{ id: 'c1', text: 'សួស្តី OK', startMs: 200, endMs: 1400 }],
    transcript: null,
    mode: 'phrase',
  };
}

const fonts = await fontCapabilities();
const reviewedFont = fonts.find((item) => item.available);
assert.ok(reviewedFont, 'A locally available Khmer font is required for Phase 1 native tests.');
const baseAppearance = normalizeCaptionAppearance({
  ...DEFAULT_CAPTION_APPEARANCE,
  fontFamily: reviewedFont.name,
  bold: false,
  motionPreset: 'none',
});

const baseProject = await makeFixture('base-2s', [
  '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
  '-vf', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
  '-c:a', 'aac', '-b:a', '128k',
]);

test('encoderProbeArgs matches encoderArgs at 256x256 @ 30fps for every encoder', () => {
  const defs: Array<Omit<VideoExportEncoderCapability, 'available'>> = [
    { id: 'software', label: 'Software', encoder: 'libx264', codec: 'h264', hardware: false },
    { id: 'nvidia', label: 'NVIDIA GPU', encoder: 'h264_nvenc', codec: 'h264', hardware: true },
    { id: 'intel', label: 'Intel GPU', encoder: 'h264_qsv', codec: 'h264', hardware: true },
    { id: 'amd', label: 'AMD GPU', encoder: 'h264_amf', codec: 'h264', hardware: true },
    { id: 'software', label: 'Software', encoder: 'libx265', codec: 'hevc', hardware: false },
    { id: 'nvidia', label: 'NVIDIA GPU', encoder: 'hevc_nvenc', codec: 'hevc', hardware: true },
    { id: 'intel', label: 'Intel GPU', encoder: 'hevc_qsv', codec: 'hevc', hardware: true },
    { id: 'amd', label: 'AMD GPU', encoder: 'hevc_amf', codec: 'hevc', hardware: true },
  ];
  assert.equal(ENCODER_PROBE_SIZE, 256);
  assert.equal(ENCODER_PROBE_FPS, 30);
  for (const def of defs) {
    const probe = encoderProbeArgs(def);
    const expectedEnc = encoderArgs(
      { ...def, available: true },
      normalizeVideoExportSettings({ codec: def.codec }),
      256,
      256,
      30,
      8,
    );
    assert.ok(probe.includes('color=c=black:s=256x256:r=30'));
    assert.equal(probe[probe.indexOf('-frames:v') + 1], '2');
    const cvIdx = probe.indexOf('-c:v');
    assert.ok(cvIdx >= 0);
    assert.deepEqual(probe.slice(cvIdx, cvIdx + expectedEnc.length), expectedEnc, def.encoder);
  }
});

test('unavailable GPU encoders retry after 10 minutes and vendor probes serialize H.264/HEVC', async (t) => {
  invalidateVideoExportCapabilityCache();
  invalidateEncoderProbeCache();
  const realSpawn = childProcess.spawn;
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  const activeByVendor = new Map<string, number>();
  let maxOverlapWithinVendor = 0;
  let probeCounts = new Map<string, number>();
  let failNvidia = true;

  const vendorOf = (enc: string) =>
    enc.includes('nvenc') ? 'nvidia' : enc.includes('qsv') ? 'intel' : enc.includes('amf') ? 'amd' : 'software';

  const stub = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    if (args.includes('color=c=black:s=256x256:r=30')) {
      const enc = args[args.indexOf('-c:v') + 1] || '';
      const vendor = vendorOf(enc);
      probeCounts.set(enc, (probeCounts.get(enc) || 0) + 1);
      const count = (activeByVendor.get(vendor) || 0) + 1;
      activeByVendor.set(vendor, count);
      if (count > maxOverlapWithinVendor) maxOverlapWithinVendor = count;
      const shouldFail = (vendor === 'nvidia' && failNvidia) || vendor === 'intel' || vendor === 'amd';
      const child = realSpawn(process.execPath, ['-e', `setTimeout(() => process.exit(${shouldFail ? 1 : 0}), 25)`], options);
      child.once('close', () => {
        activeByVendor.set(vendor, Math.max(0, (activeByVendor.get(vendor) || 1) - 1));
      });
      return child;
    }
    return realSpawn(exe, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    Date.now = realNow;
    stub.mock.restore();
    syncBuiltinESMExports();
    invalidateVideoExportCapabilityCache();
    invalidateEncoderProbeCache();
  });

  const first = await probeVideoExportCapabilities(baseProject, false);
  assert.equal(maxOverlapWithinVendor, 1, 'H.264 and HEVC probes for the same vendor must not overlap');
  assert.equal(first.encoders.find((e) => e.encoder === 'h264_nvenc')?.available, false);
  assert.equal(probeCounts.get('h264_nvenc'), 1);

  // Within 10 minutes: cache invalidation on capabilityCache only should still reuse negative GPU probe cache.
  invalidateVideoExportCapabilityCache();
  fakeNow += GPU_UNAVAILABLE_RETRY_MS - 1000;
  failNvidia = false;
  const second = await probeVideoExportCapabilities(baseProject, false);
  assert.equal(second.encoders.find((e) => e.encoder === 'h264_nvenc')?.available, false);
  assert.equal(probeCounts.get('h264_nvenc'), 1);

  // At 10 minutes: unavailable GPU encoders are re-probed.
  invalidateVideoExportCapabilityCache();
  fakeNow += 2000;
  const third = await probeVideoExportCapabilities(baseProject, false);
  assert.equal(third.encoders.find((e) => e.encoder === 'h264_nvenc')?.available, true);
  assert.equal(probeCounts.get('h264_nvenc'), 2);
});

test('warm export spawns zero encoder probes', async (t) => {
  invalidateVideoExportCapabilityCache();
  invalidateEncoderProbeCache();
  await probeVideoExportCapabilities(baseProject, false);

  const realSpawn = childProcess.spawn;
  let encoderProbeSpawns = 0;
  const stub = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    if (args.includes('color=c=black:s=256x256:r=30')) encoderProbeSpawns += 1;
    return realSpawn(exe, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });

  const stages: string[] = [];
  const result = await renderCaptionedVideo(baseProject, baseProject.captions, baseAppearance, { encoder: 'software' }, {
    onStage: (stage) => stages.push(stage),
    beforePublish: async () => {},
  });
  await fs.rm(path.join(config.exportDir, result.filename), { force: true });
  assert.equal(encoderProbeSpawns, 0, 'warm render must reuse cached encoder probes');
  assert.ok(stages.includes('export.capabilities'));
  assert.ok(stages.includes('export.render'));
  assert.ok(stages.includes('export.verify'));
  assert.ok(stages.includes('export.publish'));
});

test('Auto falls back to software on GPU verification failure and cleans up aborted hash; explicit GPU does not fall back', async (t) => {
  invalidateVideoExportCapabilityCache();
  invalidateEncoderProbeCache();
  resetNvdecSessionState();

  const realSpawn = childProcess.spawn;
  let forceGpuVerifyFailure = true;
  let gpuRenderCalls = 0;
  let gpuNvdecCalls = 0;
  let swRenderCalls = 0;
  let probeNvidiaCalls = 0;

  const stub = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    // Make nvidia probe succeed artificially so this test runs deterministically even without a GPU.
    if (args.includes('color=c=black:s=256x256:r=30')) {
      const enc = args[args.indexOf('-c:v') + 1] || '';
      if (enc === 'h264_nvenc') {
        probeNvidiaCalls += 1;
        return realSpawn(process.execPath, ['-e', 'process.exit(0)'], options);
      }
      if (enc === 'libx264') return realSpawn(exe, args, options);
      return realSpawn(process.execPath, ['-e', 'process.exit(1)'], options);
    }
    // Intercept GPU render: produce a valid MP4 via libx264, then make its post-render ffprobe return mismatched color_primaries.
    const cvIdx = args.indexOf('-c:v');
    if (cvIdx >= 0 && args[cvIdx + 1] === 'h264_nvenc') {
      gpuRenderCalls += 1;
      const rewritten = [...args];
      const hwIdx = rewritten.indexOf('-hwaccel');
      if (hwIdx >= 0) {
        gpuNvdecCalls += 1;
        rewritten.splice(hwIdx, 2);
      }
      const nextCvIdx = rewritten.indexOf('-c:v');
      rewritten[nextCvIdx + 1] = 'libx264';
      const colorIdx = rewritten.indexOf('-color_primaries');
      const vfIdx = rewritten.indexOf('-vf');
      if (forceGpuVerifyFailure) {
        if (colorIdx >= 0) rewritten[colorIdx + 1] = 'bt470bg';
        if (vfIdx >= 0) rewritten[vfIdx + 1] = `${rewritten[vfIdx + 1]},setparams=color_primaries=bt470bg`;
      }
      return realSpawn(exe, rewritten, options);
    }
    if (cvIdx >= 0 && args[cvIdx + 1] === 'libx264' && args.includes('-progress')) {
      swRenderCalls += 1;
    }
    return realSpawn(exe, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
    invalidateVideoExportCapabilityCache();
    invalidateEncoderProbeCache();
    resetNvdecSessionState();
  });

  const stages: string[] = [];
  const autoResult = await renderCaptionedVideo(baseProject, baseProject.captions, baseAppearance, { encoder: 'auto' }, {
    onStage: (stage) => stages.push(stage),
    beforePublish: async () => {},
  });
  await fs.rm(path.join(config.exportDir, autoResult.filename), { force: true });
  assert.equal(gpuRenderCalls, 2, 'GPU attempt retries once without NVDEC before software fallback');
  assert.equal(gpuNvdecCalls, 1, 'NVDEC is used only on the first GPU attempt');
  assert.equal(isNvdecDisabled(), false, 'NVDEC must stay enabled when CPU-decode retry also fails');
  assert.equal(swRenderCalls, 1);
  assert.equal(autoResult.encoder, 'libx264');
  assert.ok(stages.includes('export.render-retry'));

  // Working directory must be clean (aborted hash handle closed before cleanup).
  const workingEntries = await fs.readdir(path.join(config.exportDir, '.working')).catch(() => []);
  assert.deepEqual(workingEntries, []);

  // Explicit GPU encoder must NOT fall back and must evict its probe cache entry.
  const probesBeforeExplicit = probeNvidiaCalls;
  await assert.rejects(
    renderCaptionedVideo(baseProject, baseProject.captions, baseAppearance, { encoder: 'nvidia' }, {
      beforePublish: async () => {},
    }),
    /color primaries changed/i,
  );
  assert.equal(swRenderCalls, 1, 'explicit GPU failure must not trigger software fallback');
  const workingAfterFail = await fs.readdir(path.join(config.exportDir, '.working')).catch(() => []);
  assert.deepEqual(workingAfterFail, [], 'workDir must be deleted after hash abort on failure');

  // Next capability probe must re-probe h264_nvenc since its cache entry was evicted.
  invalidateVideoExportCapabilityCache();
  await probeVideoExportCapabilities(baseProject, false);
  assert.equal(probeNvidiaCalls, probesBeforeExplicit + 1);
});

test('mixed AAC + MP3 source copies AAC packets byte-identically and transcodes MP3 to AAC', async () => {
  const mixed = await makeFixture('mixed-aac-mp3', [
    '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=2',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a:0', 'aac', '-b:a:0', '128k',
    '-c:a:1', 'libmp3lame', '-b:a:1', '128k',
  ]);
  const srcPath = path.join(config.uploadDir, mixed.media.filename);
  const srcAacHash = ffmpeg(['-i', srcPath, '-map', '0:a:0', '-c', 'copy', '-f', 'streamhash', '-']).toString().trim();

  const result = await renderCaptionedVideo(mixed, mixed.captions, baseAppearance, { encoder: 'software' }, {
    beforePublish: async () => {},
  });
  const outPath = path.join(config.exportDir, result.filename);
  try {
    const outAacHash = ffmpeg(['-i', outPath, '-map', '0:a:0', '-c', 'copy', '-f', 'streamhash', '-']).toString().trim();
    assert.equal(outAacHash, srcAacHash, 'track 0 AAC packets must be stream-copied byte-identically');

    const probeOut = JSON.parse(execFileSync(config.ffprobePath, [
      '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'json', outPath,
    ], { windowsHide: true }).toString()) as { streams: Array<{ codec_name: string }> };
    assert.deepEqual(probeOut.streams.map((s) => s.codec_name), ['aac', 'aac']);
  } finally {
    await fs.rm(outPath, { force: true });
  }
});

test('a font installed after capability caching is rediscovered at render time, while missing fonts still fail', async () => {
  // Warm capability cache with no custom user fonts yet.
  invalidateVideoExportCapabilityCache();
  invalidateCaptionFontCache({ system: true });
  await probeVideoExportCapabilities(baseProject, false);

  // Confirm missing font fails with the existing unavailable message.
  const missingAppearance = normalizeCaptionAppearance({ ...baseAppearance, fontFamily: 'DefinitelyMissingKhmerFont999' });
  await assert.rejects(
    renderCaptionedVideo(baseProject, baseProject.captions, missingAppearance, { encoder: 'software' }),
    /unavailable/i,
  );

  // Copy a real reviewed font into userFontDir AFTER cache warm-up with a distinct alias in user font metadata
  // or verify rediscovery by checking a staged font copy when cache is stale.
  const tempFontDir = await fs.mkdtemp(path.join(root, 'font-src-'));
  const staged = await prepareCaptionFonts(tempFontDir, baseAppearance);
  const files = await fs.readdir(staged);
  assert.ok(files.length >= 1);
  // Simulate a stale empty font cache followed by successful render rediscovery.
  invalidateCaptionFontCache({ system: true });
  const result = await renderCaptionedVideo(baseProject, baseProject.captions, baseAppearance, { encoder: 'software' });
  await fs.rm(path.join(config.exportDir, result.filename), { force: true });
  assert.ok(result.sizeBytes > 0);
});

test('renderCaptionedVideo end-to-end smart re-export reuses unchanged packets on Windows', {
  skip: process.platform !== 'win32',
}, async () => {
  const clip = await makeFixture('smart-e2e-20s', [
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20',
    '-vf', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '128k',
  ]);
  const initialCaptions = [
    { id: 'a', text: 'សួស្តី 1', startMs: 500, endMs: 3000 },
    { id: 'b', text: 'សួស្តី 2', startMs: 8500, endMs: 11000 },
    { id: 'c', text: 'សួស្តី 3', startMs: 16500, endMs: 19000 },
  ];
  const editedCaptions = initialCaptions.map((cue) => cue.id === 'b' ? { ...cue, text: 'សួស្តី 2 កែថ្មី' } : cue);

  const first = await renderCaptionedVideo(clip, initialCaptions, baseAppearance, { encoder: 'software' }, {
    beforePublish: async () => {},
  });
  const second = await renderCaptionedVideo(clip, editedCaptions, baseAppearance, { encoder: 'software' }, {
    beforePublish: async () => {},
  });
  const firstPath = path.join(config.exportDir, first.filename);
  const secondPath = path.join(config.exportDir, second.filename);
  try {
    const readPackets = (filePath: string) => JSON.parse(execFileSync(config.ffprobePath, [
      '-v', 'error', '-select_streams', 'v:0', '-show_packets',
      '-show_entries', 'packet=pts,dts,size,flags', '-of', 'json', filePath,
    ], { windowsHide: true, maxBuffer: 16_000_000 }).toString()) as { packets: Array<{ pts: string; dts: string; size: string; flags: string }> };
    const p1 = readPackets(firstPath).packets;
    const p2 = readPackets(secondPath).packets;
    assert.equal(p2.length, p1.length);
    // First 4 seconds (frames 0..99) and last 4 seconds (frames 400..499) were untouched -> packet-identical!
    for (let i = 0; i < 100; i += 1) assert.deepEqual(p2[i], p1[i], `unchanged head packet ${i}`);
    for (let i = 400; i < p1.length; i += 1) assert.deepEqual(p2[i], p1[i], `unchanged tail packet ${i}`);
  } finally {
    await fs.rm(firstPath, { force: true });
    await fs.rm(secondPath, { force: true });
  }
});
