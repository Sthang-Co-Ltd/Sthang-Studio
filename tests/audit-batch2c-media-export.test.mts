import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import express from 'express';
import { normalizeCaptionAppearance, normalizeVideoExportSettings, type CaptionProject } from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-media-export-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
const { config } = await import('../apps/server/src/config.js');
const { defaultAudioOrdinal, makeAudioChunk, normalizeAudioFile, probeDefaultAudioOrdinal, waveDurationMs } = await import('../apps/server/src/services/media.js');
const { ensureNormalizedAudio } = await import('../apps/server/src/services/cache.js');
const { mediaPreviewFile, mediaPreviewStatus, startMediaPreview } = await import('../apps/server/src/services/media-preview.js');
const { chooseEncoder, decodeSpotCheck, probeVideoExportCapabilities, renderCaptionedVideo, validateVideoExportProbe } = await import('../apps/server/src/services/video-export.js');
const { fontCapabilities } = await import('../apps/server/src/services/caption-renderer.js');
const { createCaptionHandoffService, defaultCaptionHandoffDependencies } = await import('../apps/server/src/services/caption-handoff.js');
const { exportFingerprint, readExportEvidence } = await import('../apps/server/src/services/export-evidence.js');
const { createMediaReplacementService } = await import('../apps/server/src/services/media-replacement.js');
const { cancelScheduledProjectPrewarm } = await import('../apps/server/src/services/prewarm.js');
const { store } = await import('../apps/server/src/services/store.js');
const { default: projectsRouter } = await import('../apps/server/src/routes/projects.js');
await fs.mkdir(config.uploadDir, { recursive: true });
after(async () => { await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function ffmpeg(args: string[]) {
  return execFileSync(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
    windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
  });
}

async function fixture(id: string, args: string[], extension = 'mp4'): Promise<CaptionProject> {
  const filename = id + '.' + extension;
  const source = path.join(config.uploadDir, filename);
  ffmpeg([...args, source]);
  return {
    id, title: id, mode: 'phrase', createdAt: '2026-01-01', updatedAt: '2026-01-01',
    media: { filename, originalName: filename, mimeType: extension === 'wav' ? 'audio/wav' : 'video/mp4',
      size: (await fs.stat(source)).size, url: '/media/' + filename },
    transcript: null, captions: [],
  };
}
const blackVideo = ['-f', 'lavfi', '-i', 'color=black:size=320x180:rate=20:duration=3'];
const h264 = ['-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p'];
const sourceFile = (project: CaptionProject) => path.join(config.uploadDir, project.media.filename);

async function playbackCopy(project: CaptionProject) {
  let state = await startMediaPreview(project);
  const deadline = Date.now() + 30_000;
  while (state.state === 'processing' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    state = await mediaPreviewStatus(project);
  }
  assert.equal(state.state, 'ready', state.message);
  const copy = await mediaPreviewFile(project, state.url!.split('/').at(-1)!);
  return path.join(copy.dir, copy.filename);
}

function paddedWave(fmt: number, container = 'RIFF') {
  const bytes = Buffer.alloc(fmt + 32 + 32_000); // One second of 16 kHz mono PCM.
  const u16 = container === 'RIFX' ? 'writeUInt16BE' : 'writeUInt16LE';
  const u32 = container === 'RIFX' ? 'writeUInt32BE' : 'writeUInt32LE';
  bytes.write(container); bytes[u32](bytes.length - 8, 4); bytes.write('WAVEJUNK', 8);
  bytes[u32](fmt - 20 - 1, 16); // Odd JUNK length plus one pad byte before fmt.
  bytes.write('fmt ', fmt); bytes[u32](16, fmt + 4);
  bytes[u16](1, fmt + 8); bytes[u16](1, fmt + 10);
  bytes[u32](16_000, fmt + 12); bytes[u32](32_000, fmt + 16);
  bytes[u16](2, fmt + 20); bytes[u16](16, fmt + 22);
  bytes.write('data', fmt + 24); bytes[u32](container === 'RF64' ? 0xffffffff : 32_000, fmt + 28);
  return bytes;
}

test('WAV duration reads one small prefix, extending only the unread suffix for split headers', async (t) => {
  const file = path.join(root, 'padded.wav');
  const reads: number[][] = [];
  let eof = Infinity;
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (args[0] === file) {
      const read = handle.read.bind(handle);
      t.mock.method(handle, 'read', async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await read(buffer, offset, Math.min(length, eof - position), position);
        reads.push([position, length, buffer.length, result.bytesRead]);
        return result;
      });
    }
    return handle;
  });
  // End exactly at 4 KiB, then split the data header, fmt fields and fmt header respectively.
  for (const fmt of [4096 - 32, 4096 - 28, 4096 - 20, 4096 - 4]) {
    const bytes = paddedWave(fmt);
    await fs.writeFile(file, bytes);
    reads.length = 0;
    assert.equal(await waveDurationMs(file), 1000);
    // A short read may take multiple calls, each for just the remaining bytes.
    let filled = 0;
    for (const [position, length, allocated, received] of reads) {
      const target = filled < 4096 ? 4096 : bytes.length;
      assert.deepEqual([position, length, allocated], [filled, target - filled, target]);
      assert.ok(received > 0);
      filled += received;
    }
    assert.equal(filled, fmt + 32 > 4096 ? bytes.length : 4096);
  }

  // A short read followed by EOF still leaves a complete, provably truncated data declaration.
  await fs.writeFile(file, paddedWave(8192).subarray(0, -6400));
  eof = 8192 + 32;
  assert.equal(await waveDurationMs(file), 0);
});

test('WAV duration distinguishes short reads from EOF after stat', async (t) => {
  const file = path.join(root, 'shrinking.wav');
  const early = paddedWave(32);
  const late = paddedWave(8192);
  // Move the 24-byte fmt chunk behind data. The last byte before fmt is padding.
  const dataFirst = Buffer.concat([early.subarray(0, 32), early.subarray(56), early.subarray(32, 56)]);
  dataFirst.writeUInt32LE(31_999, 36);
  const dataEnd = 40 + 31_999;
  for (const [name, bytes, end, expected] of [
    ['positive short reads resume', late, undefined, 1000],
    ['payload cut in prefix', early, 2048, 0],
    ['payload cut in suffix', late, 10_240, 0],
    ['payload cut before fmt', dataFirst, dataEnd - 1, 0],
    ['only padding and fmt missing', dataFirst, dataEnd, null],
    ['RF64 still needs probing', paddedWave(8192, 'RF64'), 10_240, null],
  ] as const) {
    await t.test(name, async (sub) => {
      await fs.writeFile(file, bytes);
      let observedEnd: number | undefined;
      const open = fs.open;
      sub.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
        const handle = await open(...args);
        if (args[0] !== file) return handle;
        const read = handle.read.bind(handle);
        sub.mock.method(handle, 'read', async (buffer: Buffer, offset: number, length: number, position: number) => {
          if (position === 0 && end !== undefined) await fs.truncate(file, end);
          const result = await read(buffer, offset, Math.min(length, 1024), position);
          if (length && !result.bytesRead) observedEnd = position;
          return result;
        });
        return handle;
      });
      const duration = await waveDurationMs(file);
      assert.equal(observedEnd, end);
      assert.equal(duration, expected);
    });
  }
});

test('late WAV headers keep truncation distinct from probe fallback and respect the 1 MiB limit', async () => {
  const file = path.join(root, 'late.wav');
  const limit = 1024 * 1024;
  await fs.writeFile(file, paddedWave(limit - 32, 'RIFX'));
  assert.equal(await waveDurationMs(file), 1000);
  await fs.writeFile(file, paddedWave(limit - 30));
  assert.equal(await waveDurationMs(file), null);
  await fs.writeFile(file, paddedWave(8192, 'RF64'));
  assert.equal(await waveDurationMs(file), null);
  await fs.writeFile(file, paddedWave(8192).subarray(0, -6400));
  assert.equal(await waveDurationMs(file), 0);
  await assert.rejects(makeAudioChunk(file, path.join(root, 'late-bad.wav'), 0, 1000), /incomplete/);
});

test('a declared WAV data chunk cut short on disk causes the normal cache lookup to rebuild', async () => {
  const project = await fixture('truncation', ['-f', 'lavfi', '-i', 'sine=duration=1', '-ar', '16000'], 'wav');
  const initial = await ensureNormalizedAudio(project);
  const bytes = await fs.readFile(initial.outputPath);
  // Keep enough PCM to pass the old 100 ms sanity threshold.
  await fs.truncate(initial.outputPath, bytes.length - 6400);
  assert.equal(await waveDurationMs(initial.outputPath), 0);
  await assert.rejects(makeAudioChunk(initial.outputPath, path.join(root, 'bad.wav'), 0, 1000), /incomplete/);
  const rebuilt = await ensureNormalizedAudio(project);
  assert.equal(rebuilt.cacheHit, false);
  assert.equal(rebuilt.durationMs, 1000);
  assert.deepEqual(await fs.readFile(rebuilt.outputPath), bytes);
  assert.equal((await ensureNormalizedAudio(project)).cacheHit, true);
});

test('reopening a cached range preserves fractional mtime even across hard-linked work files', async () => {
  const project = await fixture('range', ['-f', 'lavfi', '-i', 'sine=duration=2', '-ar', '16000'], 'wav');
  const source = (await ensureNormalizedAudio(project)).outputPath;
  const work1 = path.join(root, 'first.wav');
  const work2 = path.join(root, 'retry.wav');
  assert.equal((await makeAudioChunk(source, work1, 250, 500)).cacheHit, false);
  const fractional = 1_700_000_000.123456;
  await fs.utimes(work1, fractional, fractional);
  const before = await fs.stat(work1, { bigint: true });
  assert.notEqual(before.mtimeNs % 1_000_000n, 0n);
  assert.equal((await makeAudioChunk(source, work2, 250, 500)).cacheHit, true);
  const after = await fs.stat(work2, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
});

test('normalization and playback both use the default audio when the first track is silent', async () => {
  const project = await fixture('two-tracks', [...blackVideo,
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=16000:duration=3',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', ...h264, '-c:a', 'aac',
    '-disposition:a:0', '0', '-disposition:a:1', 'default']);
  assert.equal(await probeDefaultAudioOrdinal(sourceFile(project)), 1);
  assert.equal(defaultAudioOrdinal([{ codec_type: 'video' }, { codec_type: 'audio' }, { codec_type: 'audio' }]), 0);
  assert.equal(defaultAudioOrdinal([{ codec_type: 'video' }]), null);
  const normalized = await normalizeAudioFile(sourceFile(project), path.join(root, 'track.wav'));
  assert.equal(normalized.audioOrdinal, 1);
  const playback = await playbackCopy(project);
  function peak(file: string, stream: string) {
    const pcm = ffmpeg(['-ss', '0.5', '-i', file, '-map', stream, '-t', '0.1', '-ac', '1', '-ar', '16000', '-f', 's16le', '-']);
    return Math.max(...Array.from({ length: pcm.length / 2 }, (_, i) => Math.abs(pcm.readInt16LE(i * 2))));
  }
  assert.equal(peak(sourceFile(project), '0:a:0'), 0);
  for (const file of [normalized.outputPath, playback]) assert.ok(peak(file, '0:a:0') > 1000);
});

test('a transient probe failure leaves the legacy audio cache unverified and the next request rebuilds it', async (t) => {
  const project = await fixture('legacy-two-tracks', [...blackVideo,
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=16000:duration=3',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', ...h264, '-c:a', 'aac',
    '-disposition:a:0', '0', '-disposition:a:1', 'default']);
  const current = await ensureNormalizedAudio(project);
  assert.equal(current.audioOrdinal, 1);
  const defaultWav = await fs.readFile(current.outputPath);
  ffmpeg(['-i', sourceFile(project), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-af', 'aresample=async=1:first_pts=0', current.outputPath]);
  const legacyWav = await fs.readFile(current.outputPath);
  assert.notDeepEqual(legacyWav, defaultWav);
  const metaPath = path.join(current.dir, 'audio-meta.json');
  const metadata = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  delete metadata.audioOrdinal;
  const legacyMeta = JSON.stringify(metadata);
  await fs.writeFile(metaPath, legacyMeta, 'utf8');

  const spawn = childProcess.spawn;
  let failedProbes = 0;
  const stub = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    if (exe === config.ffprobePath && args.includes('stream=codec_type:stream_disposition=default')) {
      failedProbes++;
      return spawn(process.execPath, ['-e', 'process.exit(1)'], options);
    }
    return spawn(exe, args, options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ensureNormalizedAudio(project), /could not verify the default audio track/);
    assert.equal(failedProbes, 1);
    assert.equal(await fs.readFile(metaPath, 'utf8'), legacyMeta);
    assert.deepEqual(await fs.readFile(current.outputPath), legacyWav);
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }

  const rebuilt = await ensureNormalizedAudio(project);
  assert.equal(rebuilt.cacheHit, false);
  assert.equal(rebuilt.audioOrdinal, 1);
  assert.deepEqual(await fs.readFile(rebuilt.outputPath), defaultWav);
  assert.equal(JSON.parse(await fs.readFile(metaPath, 'utf8')).audioOrdinal, 1);
  assert.equal((await ensureNormalizedAudio(project)).cacheHit, true);
});

function frameTimes(file: string): number[] {
  const raw = execFileSync(config.ffprobePath, ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  return JSON.parse(raw).frames.map((frame: { best_effort_timestamp_time: string }) => Number(frame.best_effort_timestamp_time));
}

test('a nonzero-start MP4 paints the reviewed cue on the same picture frames for source and fixed fps', async () => {
  const project = await fixture('offset', [...blackVideo, '-f', 'lavfi', '-i', 'sine=duration=3',
    ...h264, '-c:a', 'aac', '-output_ts_offset', '1']);
  const previewTimes = frameTimes(await playbackCopy(project));
  assert.deepEqual(previewTimes, frameTimes(sourceFile(project)));
  assert.equal(previewTimes[0], 1);
  assert.equal(await defaultCaptionHandoffDependencies().mediaDuration(project), 4000);
  const font = (await fontCapabilities()).find((item) => item.available);
  assert.ok(font, 'The native render requires a locally available caption font');
  const appearance = normalizeCaptionAppearance({ fontFamily: font.name, bold: false, motionPreset: 'none', textColor: '#FFFFFF' });
  const captions = [{ id: 'cue', text: 'SYNC', startMs: 1500, endMs: 2000 }];
  for (const frameRate of ['source', 30] as const) {
    const result = await renderCaptionedVideo(project, captions, appearance, { encoder: 'software', frameRate });
    const file = path.join(config.exportDir, result.filename);
    const times = frameTimes(file);
    if (frameRate === 'source') assert.deepEqual(times, previewTimes);
    else {
      assert.equal(times[0], 1);
      assert.equal(times.length, 90);
    }
    const gray = ffmpeg(['-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo', '-']);
    const frameBytes = 320 * 180;
    assert.equal(gray.length, times.length * frameBytes);
    times.forEach((time, i) => {
      const frame = gray.subarray(i * frameBytes, (i + 1) * frameBytes);
      assert.equal(frame.some((pixel) => pixel > 100), time >= 1.5 && time < 2, 'cue visibility at ' + time);
    });
  }
});

test('decode spot checks reject a successful FFmpeg seek that produced zero frames', async () => {
  const project = await fixture('spot-check', [...blackVideo, ...h264]);
  await decodeSpotCheck(sourceFile(project), 3000);
  await assert.rejects(decodeSpotCheck(sourceFile(project), 10_000), /no video frame decoded/);
});

test('HEVC-only capability and encoder selection remain available, and Match source rejects a major fps loss', async (t) => {
  const project = await fixture('hevc-only', [...blackVideo, ...h264]);
  const spawn = childProcess.spawn;
  const stub = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    // Emulate a host with no usable H.264 encoder. Run every other native probe.
    if (args.includes('color=c=black:s=256x256:r=30') && args.some((v) => v === 'libx264' || v.startsWith('h264_'))) {
      return spawn(process.execPath, ['-e', 'process.exit(1)'], options);
    }
    return spawn(exe, args, options);
  });
  syncBuiltinESMExports();
  try {
    const capabilities = await probeVideoExportCapabilities(project, true);
    assert.equal(capabilities.supported, true, capabilities.blockingReason);
    const settings = normalizeVideoExportSettings({ codec: 'hevc', encoder: 'software' });
    assert.equal(chooseEncoder(capabilities, settings).encoder, 'libx265');
    assert.throws(() => chooseEncoder(capabilities, { ...settings, codec: 'h264' }), /No usable H.264/);
    const source = { ...capabilities.source, frameRate: 30, variableFrameRate: true };
    const verify = (fps: number) => validateVideoExportProbe({ ...source, videoCodec: 'hevc', frameRate: fps }, 320, 180, source, settings);
    assert.doesNotThrow(() => verify(29.97));
    assert.doesNotThrow(() => verify(24));
    assert.throws(() => verify(2), /average frame rate/);
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
});

test('handoff accepts closing captions over a silent video outro and rejects cues beyond the video', async () => {
  const project = await fixture('outro', [...blackVideo, '-f', 'lavfi', '-i', 'sine=duration=1', ...h264, '-c:a', 'aac']);
  project.captions = [{ id: 'closing', text: 'Closing credit', startMs: 2000, endMs: 2800 }];
  project.transcript = { language: 'en', fullText: '', segments: [], timing: {
    engine: 'kfa-local', provider: 'local', model: 'fixture', sttTranscript: '', audioDurationMs: 1000,
    totalTokens: 0, anchoredTokens: 0, interpolatedTokens: 0, lowConfidenceTokens: 0, alignmentCoverage: 0, meanAlignmentScore: 0,
  } };
  const service = createCaptionHandoffService({ ...defaultCaptionHandoffDependencies(),
    getProject: async () => structuredClone(project),
    withProjectWrite: async (_id, op) => op(project, async () => { throw new Error('Unexpected write'); }),
  });
  const summary = await service.summary(project.id);
  assert.equal(summary.durationMs, 3000);
  assert.equal(summary.snapshot.durationMs, 3000);
  for (const format of ['srt', 'data'] as const) {
    const file = await service.export(project.id, { format, expectedMedia: project.media, expectedRevision: summary.revision });
    assert.match(file.body.toString(), /Closing credit/);
    if (format === 'data') assert.equal(JSON.parse(file.body.toString()).durationMs, 3000);
  }
  // Legacy GET /:id/export.srt must use the same full-video duration basis.
  await store.upsert(structuredClone(project));
  cancelScheduledProjectPrewarm(project.id);
  const app = express().use('/api/projects', projectsRouter);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const legacyOk = await fetch(`http://127.0.0.1:${address.port}/api/projects/${project.id}/export.srt`);
    assert.equal(legacyOk.status, 200);
    assert.match(await legacyOk.text(), /Closing credit/);
    const evidence = await readExportEvidence(project.id);
    assert.equal(evidence.find(entry => entry.format === 'srt')?.fingerprint, exportFingerprint(project, 'srt', 3000));
    await store.upsert({ ...structuredClone(project), captions: [{ ...project.captions[0], endMs: 3200 }] });
    cancelScheduledProjectPrewarm(project.id);
    const legacyTooLong = await fetch(`http://127.0.0.1:${address.port}/api/projects/${project.id}/export.srt`);
    assert.equal(legacyTooLong.status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  project.captions[0].endMs = 3200;
  await assert.rejects(service.summary(project.id), /duration|media/i);
  // Verified media replacements also carry a durable duration and do not
  // lose the outro when the local metadata probe is temporarily unavailable.
  Object.assign(project.media, { durationMs: 3000 });
  project.captions[0].endMs = 2800;
  const offline = createCaptionHandoffService({ ...defaultCaptionHandoffDependencies(),
    getProject: async () => project, mediaDuration: async () => { throw new Error('Fixture unavailable'); } });
  assert.equal((await offline.summary(project.id)).durationMs, 3000);
});

test('recovery enumeration cleans only expired capture stages', async () => {
  const projectId = 'recovery-stages';
  const parent = path.join(config.historyDir, projectId, 'media-replacements');
  const stage = (label: string) => path.join(parent, label.repeat(18) + '.preparing');
  const stale = stage('a');
  const fresh = stage('b');
  const final = path.join(parent, 'c'.repeat(18));
  const unrelated = path.join(parent, 'notes.preparing');
  for (const dir of [stale, fresh, final, unrelated]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'source'), 'synthetic recovery payload');
  }
  const old = new Date(Date.now() - 2 * 86_400_000);
  for (const dir of [stale, final, unrelated]) await fs.utimes(dir, old, old);
  const service = createMediaReplacementService({ store: { ...store, has: async () => true } });
  assert.deepEqual(await service.listMediaReplacements(projectId), []);
  await assert.rejects(fs.stat(stale), { code: 'ENOENT' });
  for (const dir of [fresh, final, unrelated]) assert.equal((await fs.stat(path.join(dir, 'source'))).isFile(), true);
});
