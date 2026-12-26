// Called by installed-state.mjs only after checking the restarted listener,
// synthetic state and local timing. Never request generation or test a key.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const rows = [
  { id: 'fixture-km', startMs: 400, endMs: 1200, text: 'សួស្តី', approved: true },
  { id: 'fixture-mixed', startMs: 1600, endMs: 2400, text: 'ខ្មែរ Studio', approved: true },
];
const srt = Buffer.from('\ufeff1\r\n00:00:00,400 --> 00:00:01,200\r\nសួស្តី\r\n\r\n'
  + '2\r\n00:00:01,600 --> 00:00:02,400\r\nខ្មែរ Studio\r\n');
const pixels = 640 * 360;
const frameCount = 75;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const safeId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);

async function checkedFile(...parts) {
  const file = path.join(...parts);
  assert.equal(path.relative(file, await realpath(file)), '', 'Unexpected installed file target');
  return file;
}

async function verifier(temp, stateRoot, windows) {
  // The workflow verifies the Windows archive against the installer pin.
  // The Mac clean installer prepares and verifies its private arm64 runtime.
  const bin = windows
    ? path.join(temp, 'sthang-windows-export', 'ffmpeg-9.0.1-essentials_build', 'bin')
    : path.join(stateRoot, 'tools', 'macos-arm64', 'ffmpeg-8.1.3-r1', 'bin');
  const cwd = await mkdtemp(path.join(temp, 'installed-export-'));
  const tool = async name => {
    const exe = await checkedFile(bin, name + (windows ? '.exe' : ''));
    function run(args, input) {
      const options = args[0] === '-version' ? args : ['-hide_banner', '-loglevel', 'error', ...args];
      const result = spawnSync(exe, options, {
        cwd, windowsHide: true, timeout: 60_000, maxBuffer: 20 * 1024 * 1024, input,
      });
      assert.ok(!result.error && result.status === 0, name + ' failed during installed export verification');
      return result.stdout;
    }
    const version = run(['-version']).toString().split(/\s+/);
    assert.ok(version[0] === name && version[1] === 'version'
      && (windows ? /^9\.0\.1(?:-|$)/.test(version[2]) : version[2] === '8.1.3'), 'Unexpected verifier build');
    return run;
  };
  return { cwd, ffmpeg: await tool('ffmpeg'), ffprobe: await tool('ffprobe') };
}

async function selectFont(api, stateRoot, windows) {
  const { fonts } = await api('video-export/fonts');
  const name = windows ? 'Khmer UI' : 'Khmer Sangam MN';
  if (fonts.some(font => font.available && font.name === name)) return name;
  assert.ok(!windows, 'Provisioned Windows Khmer UI unavailable');
  // A Mac may lack a suitable optional system font. Use the normal local
  // import route with the actual redistributable face from the installed UI.
  const family = 'Khmer OS Battambang';
  if (fonts.some(font => font.available && font.name === family)) return family;
  const filename = 'KhmerOS_battambang.ttf';
  const bytes = await readFile(await checkedFile(stateRoot, 'app', 'apps', 'web', 'dist',
    'fonts', 'khmer-os-battambang', filename));
  assert.equal(sha256(bytes), '4d86384ad187568003ccb7d53ff81478c9ed5a55fc630a6a03e27bd12acc971d');
  const form = new FormData();
  form.append('fonts', new Blob([bytes], { type: 'font/ttf' }), filename);
  const result = await api('video-export/fonts', 'POST', form);
  assert.ok(result.imported.includes(family) && result.fonts.some(font =>
    font.name === family && font.available && font.source === 'studio-imported'), 'Installed Khmer font import failed');
  return family;
}

async function download(route, type, size) {
  assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 4 * 1024 * 1024, 'Unexpected download size');
  const response = await fetch('http://127.0.0.1:8787/' + route, {
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type')?.split(';')[0], type);
  assert.equal(Number(response.headers.get('content-length')), size);
  return Buffer.from(await response.arrayBuffer());
}

function verifyFrames(frames, masks) {
  assert.equal(frames.length, frameCount * pixels, 'Expected three seconds of 25 fps video');
  assert.ok(masks.length === 2 && masks.every(mask => mask.length === pixels), 'Invalid native preview size');
  let changes = 0;
  for (let p = 0; p < pixels; p++) {
    if ((masks[0][p] >= 110) !== (masks[1][p] >= 110)) changes++;
  }
  assert.ok(changes > 50, 'Different captions produced indistinguishable previews');
  // The source is black and the look is static white. Compare every frame
  // with preview alpha, allowing for YUV conversion and H.264 edge noise.
  for (let index = 0; index < frameCount; index++) {
    const time = index * 40;
    const mask = masks[rows.findIndex(row => row.startMs <= time && time < row.endMs)];
    let union = 0;
    let match = 0;
    for (let p = 0; p < pixels; p++) {
      const ink = frames[index * pixels + p] >= 110;
      const expected = mask && mask[p] >= 110;
      if (expected || ink) union++;
      if (expected && ink) match++;
    }
    assert.ok(mask ? match > 30 && match / union >= 0.75 : union === 0,
      'Burned-in caption differs from native preview or timing at ' + time + ' ms');
  }
}

function verifyVideo({ ffmpeg, ffprobe }, file, preview) {
  const input = ['-protocol_whitelist', 'file', '-i', file];
  const info = JSON.parse(ffprobe(['-show_streams', '-show_frames', '-show_entries',
    'stream=codec_type,codec_name,width,height,avg_frame_rate:frame=media_type,best_effort_timestamp_time',
    '-of', 'json', ...input]));
  const video = info.streams.find(stream => stream.codec_type === 'video');
  assert.ok(info.streams.length === 2 && video?.codec_name === 'h264' && video.width === 640
    && video.height === 360 && video.avg_frame_rate === '25/1'
    && info.streams.some(stream => stream.codec_type === 'audio' && stream.codec_name === 'aac'),
  'Wrong exported video geometry, frame rate or audio/video codecs');
  const times = info.frames.filter(frame => frame.media_type === 'video');
  assert.ok(times.length === frameCount && times.every((frame, i) =>
    Math.abs(Number(frame.best_effort_timestamp_time) - i / 25) < 0.001), 'Unexpected video presentation timestamps');
  const gray = ['-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'];
  const masks = preview.frames.map(frame => ffmpeg(['-nostdin', '-protocol_whitelist', 'pipe',
    '-f', 'png_pipe', '-i', 'pipe:0', '-vf', 'alphaextract', '-frames:v', '1', ...gray], Buffer.from(frame.png, 'base64')));
  const frames = ffmpeg(['-nostdin', ...input, '-map', '0:v:0', '-frames:v', String(frameCount + 1),
    '-fps_mode', 'passthrough', ...gray]);
  verifyFrames(frames, masks);
}

function verifyProject(project, id, appearance) {
  assert.ok(project.id === id && isDeepStrictEqual(project.captionAppearance, appearance)
    && project.captions.length === rows.length && rows.every((row, i) =>
      Object.entries(row).every(([key, value]) => project.captions[i][key] === value)), 'Saved caption edit or look changed');
}

async function render(api, base, project, expectedMedia) {
  const appearance = project.captionAppearance;
  const capabilities = await api(base + '/capabilities');
  assert.ok(capabilities.supported && capabilities.subtitlesFilter
    && capabilities.fonts.some(font => font.available && font.name === appearance.fontFamily)
    && capabilities.encoders.some(item => item.available && item.id === 'software' && item.encoder === 'libx264'),
  'Installed local Khmer renderer or H.264 encoder unavailable');
  const preview = await api(base + '/preview', 'POST', {
    captions: rows, timesMs: [800, 2000], resolution: 'source', appearance,
  });
  assert.ok(preview.width === 640 && preview.height === 360 && preview.frames.length === 2
    && preview.frames[0].atMs === 800 && preview.frames[1].atMs === 2000, 'Wrong native preview samples');
  // Bind admission to the exact reviewed edit, using the public video basis
  // for a static appearance with word highlighting off.
  const expectedContentFingerprint = sha256(JSON.stringify({
    version: 1, format: 'video', media: { ...expectedMedia, mimeType: 'video/mp4' },
    content: { appearance, captions: rows.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })) },
  }));
  let job = await api(base + '/jobs', 'POST', {
    settings: { resolution: 'source', frameRate: 25, quality: 'recommended', codec: 'h264', encoder: 'software' },
    appearance, expectedMedia, expectedContentFingerprint,
  });
  const id = job.id;
  assert.ok(safeId(id), 'Unexpected job ID');
  const deadline = Date.now() + 120_000;
  while (['queued', 'running'].includes(job.status) && Date.now() < deadline) {
    await delay(500);
    job = await api('jobs/' + id);
  }
  assert.ok(job.id === id && job.type === 'export-video' && job.projectId === project.id
    && job.status === 'completed', 'Installed video export did not complete');
  const result = job.resultExport;
  assert.ok(/^Synthetic-captioned-source-[A-Za-z0-9_-]+\.mp4$/.test(result.filename)
    && result.url === '/exports/' + result.filename && result.encoder === 'libx264', 'Unexpected video result');
  return { result, preview };
}

export async function verifyInstalledExport({ api, stateRoot, version }) {
  const windows = process.platform === 'win32';
  const env = process.env;
  assert.ok((windows || process.platform === 'darwin') && env.GITHUB_ACTIONS === 'true'
    && env.RUNNER_ENVIRONMENT === 'github-hosted' && env.RUNNER_TEMP
    && (windows ? env.STUDIO_WINDOWS_SCENARIO : env.STUDIO_MACOS_SCENARIO) === 'clean'
    && /^[0-9a-f]{40}$/.test(env.STUDIO_CANDIDATE_COMMIT) && !env.GH_TOKEN && !env.GITHUB_TOKEN
    && !env.GEMINI_API_KEY && !env.GOOGLE_API_KEY, 'Requires a disposable native clean candidate');
  const temp = await realpath(env.RUNNER_TEMP);
  const root = windows ? path.join(temp, 'sthang-windows-acceptance', 'state', 'local', 'Sthang Studio', 'app')
    : path.join(temp, 'sthang-studio-macos-native', 'state with spaces');
  assert.ok(path.isAbsolute(stateRoot) && !path.relative(root, stateRoot) && !path.relative(root, await realpath(stateRoot)),
    'Unexpected installed state root');
  const health = await api('health');
  assert.ok(health.ok && health.engineVersion === version, 'Unexpected installed version');
  const { preferences } = await api('profile');
  assert.ok(preferences.analyticsConsent === 'declined' && preferences.khmerContributionConsent === 'declined',
    'Expected isolated synthetic profile');

  const tools = await verifier(temp, stateRoot, windows);
  const clip = path.join(tools.cwd, 'fixture.mp4');
  tools.ffmpeg(['-nostdin', '-n', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', clip]);
  const bytes = await readFile(clip);
  const form = new FormData();
  form.append('title', 'Synthetic');
  form.append('media', new Blob([bytes], { type: 'video/mp4' }), 'fixture.mp4');
  form.append('lastModified', String(Date.now()));
  const project = await api('projects', 'POST', form);
  const { id, media } = project;
  assert.ok(safeId(id) && !project.creation.reused && /^[A-Za-z0-9_-]+\.mp4$/.test(media.filename)
    && media.size === bytes.length && media.mimeType === 'video/mp4', 'Unexpected synthetic upload');
  const base = 'projects/' + id;
  const video = 'video-export/' + id;
  const expectedMedia = { filename: media.filename, size: media.size };
  const draft = await api(base + '/captions', 'PUT', {
    expectedMedia, expectedUpdatedAt: project.updatedAt, source: 'manual-save',
    captions: [{ ...rows[0], text: 'Draft', startMs: 200, approved: false }, rows[1]],
  });
  assert.ok(draft.project.captions[0].text === 'Draft' && draft.project.captions[0].startMs === 200,
    'Expected the original draft before editing');
  const edited = await api(base + '/captions', 'PUT', {
    expectedMedia, expectedUpdatedAt: draft.project.updatedAt, source: 'text-edit', recordCorrections: false, captions: rows,
  });
  const fontFamily = await selectFont(api, stateRoot, windows);
  const look = { fontFamily, fontSize1080: 96, bold: false, textColor: '#FFFFFF', outlineWidth1080: 0,
    shadowWidth1080: 0, backgroundEnabled: false, glowEnabled: false, motionPreset: 'none', highlightMode: 'off',
    alignment: 'center', positionBottomPct: 12, maxWidthPct: 90 };
  const { captionAppearance } = await api(video + '/appearance', 'PUT', {
    expectedMedia, expectedAppearance: edited.project.captionAppearance ?? {}, appearance: look,
  });
  assert.ok(Object.entries(look).every(([k, v]) => captionAppearance[k] === v), 'Saved look does not match request');
  const saved = await api(base);
  verifyProject(saved, id, captionAppearance);
  const subtitles = await download('api/' + base + '/export.srt', 'application/x-subrip', srt.length);
  assert.ok(subtitles.equals(srt), 'Unexpected SRT text, cue times, BOM or line endings');
  const { result, preview } = await render(api, video, saved, expectedMedia);
  const output = await checkedFile(stateRoot, 'exports', result.filename);
  const exported = await download('exports/' + result.filename, 'video/mp4', result.sizeBytes);
  assert.ok(exported.equals(await readFile(output)), 'Downloaded MP4 differs from the published file');
  verifyVideo(tools, output, preview);
  verifyProject(await api(base), id, captionAppearance);
  verifyProject(JSON.parse(await readFile(await checkedFile(stateRoot, 'data', 'projects', id + '.json'))), id, captionAppearance);
  assert.ok(bytes.equals(await readFile(await checkedFile(stateRoot, 'uploads', media.filename))), 'Source clip changed');
  console.log('PASS: installed Studio ' + version + ' persisted edit, exact SRT, native ' + fontFamily
    + ' previews and 75 decoded H.264 frames with AAC audio.');
}

// Pure in-memory negative controls. No executables, credentials, network or local installation.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.deepEqual(process.argv.slice(2), ['--self-test']);
  const masks = [0, 1].map(i => Buffer.alloc(pixels).fill(255, 100 + i * 200, 200 + i * 200));
  const frames = Buffer.alloc(pixels * frameCount);
  for (let i = 10; i < 30; i++) {
    masks[0].copy(frames, i * pixels);
    masks[1].copy(frames, (i + 30) * pixels);
  }
  verifyFrames(frames, masks);
  assert.throws(() => verifyFrames(frames, masks.toReversed()), /400 ms/);
  assert.throws(() => verifyFrames(frames.subarray(pixels), masks), /three seconds/);
  masks[0].copy(frames, 30 * pixels);
  assert.throws(() => verifyFrames(frames, masks), /1200 ms/);
  frames.fill(0, 10 * pixels, 11 * pixels);
  assert.throws(() => verifyFrames(frames, masks), /400 ms/);
  const saved = { id: 'fixture', captions: structuredClone(rows), captionAppearance: {} };
  verifyProject(saved, saved.id, {});
  saved.captions[0].text = 'Draft';
  assert.throws(() => verifyProject(saved, saved.id, {}), /Saved caption edit/);
  console.log('PASS: installed export frame and persistence controls.');
}
