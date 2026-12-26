// Run only after the platform harness has verified ownership of the installed
// listener. This exercise deliberately never calls the connection test, paid
// generation, or any remote service. The credential is unique, fake and local.
import { randomUUID, createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { verifyInstalledExport } from './installed-export.mjs';

function check(ok, detail) {
  if (!ok) throw new Error('Installed state acceptance failed: ' + detail);
}

function waveform() {
  const rate = 16000;
  const samples = 3 * rate;
  const wav = Buffer.alloc(44 + 2 * samples);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    wav.writeInt16LE(Math.round(6500 * Math.sin(2 * Math.PI * 180 * t) * Math.sin(4 * Math.PI * t) ** 2), 44 + i * 2);
  }
  return wav;
}

async function api(route, method = 'GET', body) {
  const json = body !== undefined && !(body instanceof FormData);
  const response = await fetch('http://127.0.0.1:8787/api/' + route, {
    method, redirect: 'error', signal: AbortSignal.timeout(180_000),
    headers: json ? { 'Content-Type': 'application/json' } : {},
    body: json ? JSON.stringify(body) : body,
  });
  check(response.ok, method + ' ' + route + ' HTTP ' + response.status);
  return response.json();
}

const glossary = ['Studio fixture'];
const context = { description: 'Synthetic studio timing check', vocabulary: ['កម្ពុជា'] };
const first = { id: 'fixture-one', startMs: 100, endMs: 1400, text: 'សួស្តី' };
const second = { id: 'fixture-two', startMs: 1600, endMs: 2800, text: 'Cambodia', approved: true,
  timingLocked: true, textLocked: true };
const earlier = { ...second, text: 'Cambodi', approved: false, timingLocked: false, textLocked: false };
const keyHash = value => createHash('sha256').update(value).digest('hex');
const mediaOf = project => ({ filename: project.media.filename, size: project.media.size });

async function seed() {
  const settings = await api('system/llm-settings');
  check(!settings.configured && settings.keySource === 'none', 'expected a disposable empty credential store');
  check((await api('projects?summary=1')).length === 0, 'expected an empty library');
  const disposable = 'studio-local-fixture-' + randomUUID();
  const saved = await api('system/llm-settings', 'PUT', { apiKey: disposable });
  check(saved.keySource === 'secure-store' && saved.maskedKey === '••••••••' + disposable.slice(-4)
    && !JSON.stringify(saved).includes(disposable), 'native protected storage or masking');
  await api('profile', 'PATCH', { defaultVocabulary: glossary, preferences: {
    interfaceLanguage: 'km', reviewFocusMode: 'brackets', analyticsConsent: 'declined', khmerContributionConsent: 'declined',
  } });
  const form = new FormData();
  form.append('media', new Blob([waveform()], { type: 'audio/wav' }), 'synthetic.wav');
  form.append('title', 'Studio native acceptance');
  form.append('lastModified', String(Date.now()));
  const project = await api('projects', 'POST', form);
  const base = 'projects/' + encodeURIComponent(project.id);
  const expectedMedia = mediaOf(project);
  const initial = await api(base + '/context', 'PUT', {
    expectedMedia, expectedUpdatedAt: project.updatedAt, transcriptionContext: context,
  });
  const draft = await api(base + '/captions', 'PUT', {
    expectedMedia, expectedUpdatedAt: initial.updatedAt, source: 'manual-save',
    captions: [first, earlier],
  });
  const result = await api(base + '/captions', 'PUT', {
    expectedMedia, expectedUpdatedAt: draft.project.updatedAt, source: 'text-edit',
    recordCorrections: true, captions: [first, second],
  });
  check(result.correctionsCreated === 1, 'expected one correction in the inbox');
  return { id: project.id, maskedHash: keyHash(saved.maskedKey) };
}

// Timing can reuse cached audio. Check the actual uploaded source separately.
export async function verifyUploadedMedia(stateRoot, project) {
  const { filename, size } = project.media;
  check(/^[A-Za-z0-9_-]{1,160}\.wav$/.test(filename), 'unexpected media filename');
  const file = path.join(stateRoot, 'uploads', filename);
  check(path.relative(file, await realpath(file)) === '', 'unexpected media target');
  const expected = waveform();
  check(size === expected.length && (await readFile(file)).equals(expected), 'changed source media');
}

// An intact history index alone cannot restore a missing or corrupt payload.
export async function checkpointHash(stateRoot, project, history) {
  const item = history.find(entry => entry.source === 'text-edit' && entry.captionCount === 2);
  const safe = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
  check(safe(item?.id) && safe(project.id), 'caption history');
  const file = path.join(stateRoot, 'data', 'history', project.id, item.id + '.json');
  check(path.relative(file, await realpath(file)) === '', 'unexpected history target');
  const bytes = await readFile(file);
  const entry = JSON.parse(bytes);
  const saved = entry.snapshot;
  check(entry.id === item.id && entry.projectId === project.id && entry.source === 'text-edit'
    && saved?.id === project.id && isDeepStrictEqual(mediaOf(saved), mediaOf(project))
    && saved.captions.length === 2 && isDeepStrictEqual(saved.transcriptionContext, context)
    && [first, earlier].every((row, i) => Object.entries(row).every(([k, v]) => saved.captions[i][k] === v)),
  'pre-edit checkpoint text, locks or media');
  return keyHash(bytes);
}

async function snapshot({ id, maskedHash }, stateRoot) {
  const base = 'projects/' + encodeURIComponent(id);
  const settings = await api('system/llm-settings');
  check(settings.configured && settings.keySource === 'secure-store' && typeof settings.maskedKey === 'string'
    && keyHash(settings.maskedKey) === maskedHash && !Object.hasOwn(settings, 'apiKey'), 'saved credential not available');
  const doctor = await api('system/doctor');
  for (const name of ['ffmpeg', 'ffmpeg-ass', 'ffprobe', 'python', 'kfa', 'onnx', 'kfa-model', 'gemini-key', 'gemini-storage',
    'uploads', 'data', 'history', 'project-readability']) {
    check(doctor.checks.some(item => item.id === name && item.status === 'ok'), 'System Check ' + name);
  }
  check(doctor.overall !== 'error', 'System Check reported an error');
  const project = await api(base);
  check(project.id === id && project.captions.length === 2 && project.captions[0].text === first.text
    && Object.entries(second).every(([key, value]) => project.captions[1][key] === value), 'caption values, approvals or locks');
  check(isDeepStrictEqual(project.transcriptionContext, context), 'project context');
  const profile = await api('profile');
  const correction = profile.correctionEvents.find(item => item.projectId === id && item.captionId === second.id);
  check(correction?.status === 'pending' && correction.originalText === 'Cambodi' && correction.correctedText === second.text,
    'correction inbox');
  check(isDeepStrictEqual(profile.defaultVocabulary, glossary) && profile.preferences.interfaceLanguage === 'km'
    && profile.preferences.reviewFocusMode === 'brackets', 'vocabulary or preferences');
  const history = await api(base + '/history');
  await verifyUploadedMedia(stateRoot, project);
  const checkpoint = await checkpointHash(stateRoot, project, history);
  // Measure the actual local, exact-word path. Synthetic audio exercises
  // model execution and the API contract, not speech alignment accuracy.
  const timing = await api(base + '/caption-word-timing', 'POST',
    { expectedMedia: mediaOf(project), caption: project.captions[0] });
  check(timing.basis?.text === first.text && timing.wordTiming?.words?.length > 0, 'local Khmer timing');
  return { media: mediaOf(project), captions: project.captions, correction, history, checkpoint };
}

export async function verifyInstalledState({ mode, version, receipt, stateRoot }) {
  check(['seed', 'verify'].includes(mode) && /^\d+\.\d+\.\d+$/.test(version), 'invalid invocation');
  check(['win32', 'darwin'].includes(process.platform) && process.env.GITHUB_ACTIONS === 'true'
    && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.RUNNER_TEMP
    && !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN && !process.env.GEMINI_API_KEY, 'requires an isolated native runner');
  const temp = await realpath(process.env.RUNNER_TEMP);
  const expectedRoot = process.platform === 'win32'
    ? path.join(temp, 'sthang-windows-acceptance', 'state', 'local', 'Sthang Studio', 'app')
    : path.join(temp, 'sthang-studio-macos-native', 'state with spaces');
  check(path.isAbsolute(stateRoot) && path.relative(expectedRoot, stateRoot) === ''
    && path.relative(expectedRoot, await realpath(stateRoot)) === '', 'installation root');
  const relative = path.relative(temp, await realpath(path.dirname(receipt)));
  check(path.isAbsolute(receipt) && !path.isAbsolute(relative) && !relative.split(path.sep).includes('..'), 'receipt location');
  const health = await api('health');
  check(health.ok && health.engineVersion === version && health.timing?.configured && health.timing.engine === 'kfa-local',
    'installed app version or local timing readiness');
  if (mode === 'seed') {
    const identity = await seed();
    const state = await snapshot(identity, stateRoot);
    await writeFile(receipt, JSON.stringify({ ...identity, state }), { flag: 'wx', mode: 0o600 });
  } else {
    const expected = JSON.parse(await readFile(receipt, 'utf8'));
    check(isDeepStrictEqual(await snapshot(expected, stateRoot), expected.state), 'changed project, history or correction data');
    const scenario = process.platform === 'win32' ? process.env.STUDIO_WINDOWS_SCENARIO : process.env.STUDIO_MACOS_SCENARIO;
    if (scenario === 'clean') await verifyInstalledExport({ api, stateRoot, version });
  }
  console.log('PASS: installed Studio ' + version + ' ' + mode + ' (synthetic project, settings, protected storage, System Check and local timing).');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, version, receipt, stateRoot] = process.argv;
  await verifyInstalledState({ mode, version, receipt, stateRoot });
}
