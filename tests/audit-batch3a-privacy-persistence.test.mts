import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import express from 'express';
import type { CaptionProject } from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-batch3a-'));
Object.assign(process.env, {
  STHANG_STUDIO_STATE_ROOT: root, STHANG_STUDIO_ENV_FILE: path.join(root, 'absent.env'),
  STHANG_CONTRIBUTION_ENDPOINT: '', STHANG_ANALYTICS_ENDPOINT: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '',
  LOCAL_TIMING_PYTHON: path.join(root, 'absent-python'), LOCALAPPDATA: root, XDG_CONFIG_HOME: root,
});
const { config } = await import('../apps/server/src/config.js');
// Empty environment overrides select packaged defaults. Keep this fixture
// offline unless an individual test explicitly installs a synthetic endpoint.
config.contributionEndpoint = '';
config.analyticsEndpoint = '';
const { store } = await import('../apps/server/src/services/store.js');
const { historyStore } = await import('../apps/server/src/services/history-store.js');
const { profileStore } = await import('../apps/server/src/services/profile-store.js');
const { contributionStore } = await import('../apps/server/src/services/contribution-store.js');
const { approvedContributionCandidates } = await import('../apps/server/src/services/contribution-core.js');
const { mediaFingerprint } = await import('../apps/server/src/services/cache.js');
const { cancelScheduledProjectPrewarm } = await import('../apps/server/src/services/prewarm.js');
const { jobAdmission } = await import('../apps/server/src/services/job-admission.js');
const { isLoadableProject } = await import('../apps/server/src/services/project-storage.js');
const app = express();
app.use(express.json());
app.use('/projects', (await import('../apps/server/src/routes/projects.js')).default);
app.use('/profile', (await import('../apps/server/src/routes/profile.js')).default);
app.use('/contribution', (await import('../apps/server/src/routes/contribution.js')).default);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
const localFetch = globalThis.fetch.bind(globalThis);
function request(route: string, method: string, body?: unknown) {
  return localFetch(origin + route, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
async function write(file: string, contents: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
}
function fixture(id: string): CaptionProject {
  const filename = id + '.wav';
  return {
    id, title: id, createdAt: '2026-01-01', updatedAt: '2026-01-01', mode: 'phrase', transcript: null,
    media: { filename, originalName: filename, mimeType: 'audio/wav', size: 32044, url: '/media/' + filename },
    captions: [{ id: 'cue', startMs: 0, endMs: 1000, text: 'ខុស', timingSource: 'stt' }],
  };
}
after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(path.dirname(root), os.tmpdir());
  assert.match(path.basename(root), /^studio-batch3a-/);
  await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
});

test('an analytics-only write after withdrawal leaves the Contributor choice revoked', async () => {
  const patch = (preferences: object) => request('/profile', 'PATCH', { preferences });
  assert.equal((await patch({ khmerContributionConsent: 'granted' })).status, 200);
  const older = await (await localFetch(origin + '/profile')).json();
  assert.equal(older.preferences.khmerContributionConsent, 'granted');
  assert.equal((await request('/contribution/withdraw', 'POST')).status, 200);
  const updated = await (await patch({ analyticsConsent: 'granted' })).json();
  assert.equal(updated.preferences.khmerContributionConsent, 'declined');
  assert.equal(updated.preferences.analyticsConsent, 'granted');
  assert.equal(JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8')).active, false);
});

test('lost upload acknowledgement keeps contributor-wide deletion available with zero receipts', async (t) => {
  await fs.rm(config.contributionStateFile, { force: true });
  await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
  await contributionStore.syncConsent();
  const state = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
  state.candidates.push({ id: 'lost', projectId: 'lost-response', status: 'queued', attempts: 1 });
  await write(config.contributionStateFile, JSON.stringify(state));
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.ok(new Headers(init.headers).get('X-Sthang-Contributor-Token') === state.withdrawalToken);
    calls.push(new URL(url).pathname);
    return Response.json({ withdrawn: true });
  });
  const queued = await contributionStore.status();
  assert.equal(queued.contributorEnrolled, true);
  assert.equal(queued.queued, 1);
  assert.equal(queued.submitted + queued.verified, 0);
  config.contributionEndpoint = 'https://fixture.invalid';
  try {
    const res = await request('/contribution/withdraw', 'POST');
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.withdrawalPending, false);
    assert.equal(result.consent, 'declined');
    assert.deepEqual(calls, ['/v1/contributors/' + state.contributorId + '/withdraw']);
    const retired = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
    assert.equal(retired.contributorId, undefined);
    assert.equal(retired.withdrawalToken, undefined);
    await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
    await contributionStore.syncConsent();
    const rejoined = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
    assert.equal(rejoined.active, true);
    assert.ok(rejoined.contributorId && rejoined.contributorId !== state.contributorId);
    assert.ok(rejoined.withdrawalToken && rejoined.withdrawalToken !== state.withdrawalToken);
  } finally { config.contributionEndpoint = ''; }
});

test('authorization failure preserves the deletion request and the exact original credentials', async (t) => {
  await fs.rm(config.contributionStateFile, { force: true });
  await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
  await contributionStore.syncConsent();
  const before = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'not authorized' }, { status: 403 }));
  config.contributionEndpoint = 'https://fixture.invalid';
  try {
    assert.equal((await request('/contribution/withdraw', 'POST')).status, 200);
    await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
    await contributionStore.syncConsent();
    await contributionStore.syncPending();
    const pending = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
    assert.equal(pending.withdrawalPending, true);
    assert.equal(pending.active, false);
    assert.ok(pending.contributorId === before.contributorId);
    assert.ok(pending.withdrawalToken === before.withdrawalToken);
  } finally {
    config.contributionEndpoint = '';
    await fs.rm(config.contributionStateFile, { force: true });
  }
});

test('opting back in preserves credentials without an unambiguous legacy withdrawal', async () => {
  await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
  const withdrawn = { id: 'retired', projectId: 'legacy', status: 'withdrawn' };
  const identity = { contributorId: crypto.randomUUID(), withdrawalToken: crypto.randomUUID() };
  for (const state of [
    { active: false, withdrawalPending: true, candidates: [withdrawn] },
    { active: true, withdrawalPending: false, candidates: [withdrawn] },
    { active: false, withdrawalPending: false, candidates: [] },
    ...['queued', 'uploading', 'submitted', 'verified', 'rejected'].map((status) => ({
      active: false, withdrawalPending: false, candidates: [withdrawn, { id: 'other', projectId: 'legacy', status }],
    })),
  ]) {
    await write(config.contributionStateFile, JSON.stringify({ version: 1, ...identity, ...state }));
    await contributionStore.syncConsent();
    const saved = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
    assert.equal(saved.active, !state.withdrawalPending);
    assert.equal(saved.withdrawalPending, state.withdrawalPending);
    assert.ok(saved.contributorId === identity.contributorId);
    assert.ok(saved.withdrawalToken === identity.withdrawalToken);
  }
  await fs.rm(config.contributionStateFile);
});

test('body timeout releases admission, the next sample uploads, and one sync tries the failing sample once', { timeout: 25_000 }, async (t) => {
  const p = fixture('queue');
  await fs.mkdir(config.uploadDir, { recursive: true });
  execFileSync(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '1', path.join(config.uploadDir, p.media.filename)], { windowsHide: true });
  p.media.size = (await fs.stat(path.join(config.uploadDir, p.media.filename))).size;
  await store.upsert(p);
  cancelScheduledProjectPrewarm(p.id);
  await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
  await contributionStore.syncConsent();
  const state = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
  state.candidates = ['stalled', 'healthy'].map((id) => ({
    id, projectId: p.id, mediaFingerprint: mediaFingerprint(p), captionId: 'cue', correctionEventIds: [],
    startMs: 0, endMs: 1000, originalText: 'ខុស', correctedText: 'ត្រូវ', status: 'queued', attempts: 0,
  }));
  await write(config.contributionStateFile, JSON.stringify(state));
  const attempted: string[] = [];
  const corrected = [{ ...p.captions[0], text: 'ត្រូវ' }];
  await profileStore.recordCaptionChanges(p, p.captions, corrected);
  let addedDuringSync: string | undefined;
  let bodyAborted = false;
  let statusRead = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/status')) { statusRead = true; return Response.json({ samples: [] }); }
    const { candidateId } = JSON.parse(String(init.body));
    attempted.push(candidateId);
    if (candidateId === 'healthy') {
      const [newlyApproved] = await contributionStore.captureApprovedCorrections(p, corrected, [{ ...corrected[0], approved: true }]);
      addedDuringSync = newlyApproved.id;
      return Response.json({ receiptId: 'fixture-receipt' });
    }
    if (candidateId === addedDuringSync) return Response.json({ receiptId: 'later-receipt' });
    const signal = init.signal!;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
        signal.addEventListener('abort', () => { bodyAborted = true; controller.error(signal.reason); }, { once: true });
      },
    }));
  });
  config.contributionEndpoint = 'https://fixture.invalid';
  try {
    await contributionStore.syncPending();
    assert.equal(bodyAborted, true);
    assert.ok(addedDuringSync);
    assert.deepEqual(attempted, ['stalled', 'healthy', addedDuringSync]);
    assert.equal(statusRead, true);
    const status = await contributionStore.status();
    assert.equal(status.queued, 1); assert.equal(status.submitted, 2);
    assert.ok(status.lastError);
    await jobAdmission.changeProjectMedia(p.id, () => false, async () => {});
  } finally { config.contributionEndpoint = ''; }
});

test('new correction events, legacy events, and duplicate detection respect changed audio', async () => {
  await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
  await contributionStore.syncConsent();
  const original = fixture('lineage');
  const corrected = [{ ...original.captions[0], text: 'ត្រូវ' }];
  const old = (await profileStore.recordCaptionChanges(original, original.captions, corrected)).created[0];
  assert.equal(old.sourceMediaFingerprint, mediaFingerprint(original));
  const replacement: CaptionProject = { ...original, media: { ...original.media, filename: 'replacement.wav' },
    mediaAlignment: { state: 'unverified-audio-change', acceptedAt: new Date().toISOString(), sourceRevision: original.updatedAt } };
  const candidates = (project: CaptionProject, correctionEvents: typeof old[]) => approvedContributionCandidates({
    project, correctionEvents, before: corrected, after: [{ ...corrected[0], approved: true }],
    mediaFingerprint: mediaFingerprint(project), consentGrantedAt: '2000-01-01',
  });
  const { sourceMediaFingerprint: _fingerprint, ...legacy } = old;
  assert.equal(candidates(original, [legacy]).length, 1);
  assert.deepEqual(candidates(replacement, [old, legacy]), []);
  const fresh = (await profileStore.recordCaptionChanges(replacement, original.captions, corrected)).created;
  assert.deepEqual(candidates(replacement, [old, legacy, ...fresh])[0].correctionEventIds, [fresh[0].id]);
  const [queued] = await contributionStore.captureApprovedCorrections(replacement, corrected, [{ ...corrected[0], approved: true }]);
  assert.equal(queued.sourceMediaFingerprint, mediaFingerprint(replacement));
});

test('an old queue entry stamped at approval cannot send a different recording after upgrade', async (t) => {
  const p = fixture('upgraded-queue');
  const [cue] = p.captions;
  const corrected = { ...cue, text: 'ត្រូវ' };
  const [event] = (await profileStore.recordCaptionChanges(p, [cue], [corrected])).created;
  const replacement: CaptionProject = { ...p, media: { ...p.media, filename: 'replacement-source.wav' },
    mediaAlignment: { state: 'unverified-audio-change', acceptedAt: new Date().toISOString(), sourceRevision: p.updatedAt } };
  await store.upsert(replacement); cancelScheduledProjectPrewarm(p.id);
  await profileStore.patch({ preferences: { khmerContributionConsent: 'granted' } });
  await contributionStore.syncConsent();
  const state = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
  state.candidates = [{ id: 'legacy-approval', projectId: p.id, captionId: cue.id, correctionEventIds: [event.id],
    mediaFingerprint: mediaFingerprint(replacement), status: 'queued' }];
  await write(config.contributionStateFile, JSON.stringify(state));
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
  config.contributionEndpoint = 'https://fixture.invalid';
  try {
    await contributionStore.syncPending();
    assert.equal((await contributionStore.status()).queued, 0);
    assert.equal(network.mock.callCount(), 0);
  } finally { config.contributionEndpoint = ''; }
});

test('malformed saved state survives automatic contribution recovery, correction capture, and History writes', async () => {
  const p = fixture('unreadable');
  await profileStore.get();
  const originalProfile = await fs.readFile(config.profileFile);
  try {
    for (const damaged of ['{truncated', 'null', '{}', '{"version":1,"preferences":{},"correctionEvents":{}}']) {
      await write(config.profileFile, damaged);
      await assert.rejects(profileStore.get(), /saved Studio profile could not be read/);
      await assert.rejects(profileStore.patch({ defaultVocabulary: ['replacement'] }), /saved Studio profile could not be read/);
      await assert.rejects(profileStore.recordCaptionChanges(p, p.captions, [{ ...p.captions[0], text: 'changed' }]));
      assert.equal(await fs.readFile(config.profileFile, 'utf8'), damaged);
      await write(config.contributionStateFile, damaged);
      config.contributionEndpoint = 'https://fixture.invalid';
      await contributionStore.syncPending();
      await assert.rejects(contributionStore.requestWithdrawal());
      assert.equal(await fs.readFile(config.contributionStateFile, 'utf8'), damaged);
      const index = path.join(config.historyDir, p.id, 'index.json');
      const legacy = path.join(config.historyDir, p.id + '.json');
      for (const file of [legacy, index]) {
        await write(file, damaged);
        await assert.rejects(historyStore.checkpoint(p, 'Fixture', 'manual-save'));
        assert.equal(await fs.readFile(file, 'utf8'), damaged);
        await fs.rm(file);
      }
    }
  } finally {
    config.contributionEndpoint = '';
    await fs.writeFile(config.profileFile, originalProfile);
    await fs.rm(config.contributionStateFile, { force: true });
  }
  const entry = await historyStore.checkpoint(p, 'Autosave', 'autosave');
  const snapshot = path.join(config.historyDir, p.id, entry.id + '.json');
  await write(snapshot, '{damaged');
  await assert.rejects(historyStore.checkpoint({ ...p, captions: [] }, 'Autosave', 'autosave', { dedupeWindowMs: 60_000 }));
  assert.equal(await fs.readFile(snapshot, 'utf8'), '{damaged');
});

test('only a validated profile import quarantines corrupt bytes and restores the profile', async () => {
  const saved = await profileStore.get();
  // Replacement decoding would turn this into valid JSON with a silently changed term.
  const damaged = Buffer.concat([Buffer.from('{"version":1,"preferences":{},"defaultVocabulary":["'),
    Buffer.from([0xff]), Buffer.from('"]}\r\n')]);
  const directory = path.dirname(config.profileFile);
  const names = await fs.readdir(directory);
  const backup = { ...saved, defaultVocabulary: ['Recovered term'], preferences: {
    ...saved.preferences, analyticsConsent: 'granted', khmerContributionConsent: 'granted',
    privacyUpgradeNoticeVersion: 'foreign-marker',
  } };
  try {
    await fs.writeFile(config.profileFile, damaged);
    await assert.rejects(profileStore.get(), /saved Studio profile could not be read/);
    await assert.rejects(profileStore.patch({ defaultVocabulary: [] }), /saved Studio profile could not be read/);
    for (const invalid of [{ version: 1 }, { ...backup, videoExportPresets: {} }, { ...backup, topicPacks: [null] },
      { ...backup, correctionEvents: [{ id: 'missing-project' }] }, { ...backup, correctionRules: [{ canonical: [] }] },
      { ...backup, preferences: { reviewPreRollMs: { toString: 'invalid' } } }]) {
      assert.equal((await request('/profile/import', 'POST', invalid)).status, 400);
      assert.deepEqual(await fs.readFile(config.profileFile), damaged);
      assert.deepEqual(await fs.readdir(directory), names);
    }
    const reply = await request('/profile/import', 'POST', backup);
    assert.equal(reply.status, 200);
    const installed = await reply.json();
    assert.deepEqual(installed.defaultVocabulary, backup.defaultVocabulary);
    assert.equal(installed.preferences.analyticsConsent, 'unset');
    assert.equal(installed.preferences.khmerContributionConsent, 'unset');
    assert.equal(installed.preferences.privacyUpgradeNoticeVersion, undefined);
    assert.deepEqual(JSON.parse(await fs.readFile(config.profileFile, 'utf8')), installed);
    const copies = (await fs.readdir(directory)).filter((name) => /^profile\.corrupt-.*\.json$/.test(name));
    assert.equal(copies.length, 1);
    assert.deepEqual(await fs.readFile(path.join(directory, copies[0])), damaged);
  } finally { await fs.writeFile(config.profileFile, JSON.stringify(saved)); }
});

test('I/O failure preserves the readable source bytes in each store', async (t) => {
  const p = fixture('io-failure');
  await historyStore.checkpoint(p, 'Before', 'manual-save');
  await contributionStore.syncConsent();
  const paths = [config.profileFile, config.contributionStateFile, path.join(config.historyDir, p.id, 'index.json')];
  const read = fs.readFile.bind(fs);
  const before = await Promise.all(paths.map((file) => read(file)));
  t.mock.method(fs, 'readFile', async (file: string, ...args: unknown[]) => {
    if (paths.includes(String(file))) throw Object.assign(new Error('Synthetic I/O error'), { code: 'EACCES' });
    return Reflect.apply(read, fs, [file, ...args]);
  });
  await assert.rejects(profileStore.patch({ defaultVocabulary: ['change'] }));
  await assert.rejects(contributionStore.removeProject(p.id));
  await assert.rejects(historyStore.checkpoint({ ...p, captions: [] }, 'After', 'manual-save'));
  assert.deepEqual(await Promise.all(paths.map((file) => read(file))), before);
});

test('caption saves reject every unloadable row before History and acknowledge captions despite profile failure', async () => {
  const p = await store.upsert(fixture('caption-save'));
  cancelScheduledProjectPrewarm(p.id);
  const save = (captions: unknown[]) => request('/projects/' + p.id + '/captions', 'PUT', {
    expectedMedia: p.media, expectedUpdatedAt: p.updatedAt, captions,
  });
  for (const row of [null, {}, ...['id', 'text', 'startMs', 'endMs'].map((key) => ({ ...p.captions[0], [key]: null }))]) {
    assert.equal((await save([p.captions[0], row])).status, 400);
    assert.equal((await store.get(p.id))?.updatedAt, p.updatedAt);
  }
  const overflow = JSON.stringify({ expectedMedia: p.media, expectedUpdatedAt: p.updatedAt,
    captions: [{ ...p.captions[0], endMs: 'overflow' }] }).replace('"overflow"', '1e400');
  assert.equal((await localFetch(origin + '/projects/' + p.id + '/captions', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: overflow,
  })).status, 400);
  assert.deepEqual(await historyStore.list(p.id), []);
  await profileStore.get();
  const profile = await fs.readFile(config.profileFile);
  try {
    await write(config.profileFile, '{damaged');
    const captions = [{ ...p.captions[0], text: 'បាន' }];
    const response = await save(captions);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.correctionsCreated, 0);
    const stored = JSON.parse(await fs.readFile(path.join(path.dirname(config.dataFile), 'projects', p.id + '.json'), 'utf8'));
    assert.ok(isLoadableProject(stored)); assert.deepEqual(stored, result.project);
    assert.deepEqual(stored.captions, captions);
    assert.equal(await fs.readFile(config.profileFile, 'utf8'), '{damaged');
  } finally { await fs.writeFile(config.profileFile, profile); }
});

function childEnvironment(state: string, port: number, webRoot = '') {
  return { ...process.env, PORT: String(port), STHANG_STUDIO_STATE_ROOT: state, STHANG_STUDIO_ENV_FILE: path.join(state, 'absent.env'),
    LOCALAPPDATA: state, XDG_CONFIG_HOME: state, STHANG_STUDIO_WEB_ROOT: webRoot, DOTENV_CONFIG_QUIET: 'true' };
}

test('a second Studio process that cannot bind leaves working exports and queued jobs intact', async () => {
  const state = path.join(root, 'duplicate');
  const marker = path.join(state, 'exports', '.working', 'active-render');
  const jobs = path.join(state, 'data', 'jobs.json');
  const original = JSON.stringify([{ id: 'owned', type: 'export-video', projectId: 'p', projectTitle: 'p', status: 'queued',
    stage: 'queued', message: '', createdAt: '2026-01-01', updatedAt: '2026-01-01', progress: 0, canResume: false, payload: {} }]);
  await write(jobs, original); await write(marker, 'in use');
  const duplicate = spawnSync(process.execPath, ['--import', 'tsx', 'apps/server/src/index.ts'], {
    env: childEnvironment(state, (server.address() as AddressInfo).port), timeout: 15_000, windowsHide: true, encoding: 'utf8',
  });
  assert.equal(duplicate.status, 1);
  assert.ok(duplicate.stderr.includes('EADDRINUSE'));
  assert.equal(await fs.readFile(marker, 'utf8'), 'in use');
  assert.equal(await fs.readFile(jobs, 'utf8'), original);
});

// Capture the actual ephemeral listener port. Observe ordering using only
// the local filesystem boundary; the child runs the normal Studio entry point.
const observeStartup = `
  import http from 'node:http';
  import fs from 'node:fs/promises';
  import path from 'node:path';
  const state = process.env.STHANG_STUDIO_STATE_ROOT;
  const working = path.join(state, 'exports', '.working');
  const events = [];
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function(...args) {
    this.once('listening', () => {
      events.push('bound');
      process.send({ port: this.address().port });
    });
    return listen.apply(this, args);
  };
  const remove = fs.rm.bind(fs), mkdir = fs.mkdir.bind(fs), read = fs.readFile.bind(fs);
  fs.rm = async (...args) => {
    if (args[0] === working) events.push('cleanup');
    return remove(...args);
  };
  fs.mkdir = async (...args) => {
    const result = await mkdir(...args);
    if (args[0] === working) events.push('clean');
    return result;
  };
  fs.readFile = async (...args) => {
    if (args[0] === path.join(state, 'data', 'jobs.json')) process.send({ startup: [...events, 'load jobs'] });
    return read(...args);
  };
  await import('./apps/server/src/index.ts');
`;

for (const packaged of [false, true]) test(`local HTTP boundaries and startup order with packaged web root ${packaged ? 'set' : 'unset'}`, { timeout: 20_000 }, async () => {
  const state = path.join(root, packaged ? 'packaged' : 'separate-web');
  const webRoot = packaged ? path.join(state, 'web') : '';
  if (webRoot) await write(path.join(webRoot, 'index.html'), 'Studio fixture');
  const marker = path.join(state, 'exports', '.working', 'stale');
  await write(marker, 'stale');
  await write(path.join(state, 'uploads', 'fixture.svg'), '<svg/>');
  await write(path.join(state, 'exports', 'fixture.html'), 'fixture document');
  await write(path.join(state, 'uploads', 'fixture.mp4'), 'media bytes');
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', observeStartup], {
    windowsHide: true, env: childEnvironment(state, 0, webRoot), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  const sentinel = 'synthetic-private-field';
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream!.on('data', (chunk) => { output += chunk.toString(); });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('exit', () => reject(new Error('Fixture server exited before startup')));
      let port = 0;
      child.on('message', (message: { port?: number; startup?: string[] }) => {
        if (message.port) port = message.port;
        if (message.startup) {
          try { assert.deepEqual(message.startup, ['bound', 'cleanup', 'clean', 'load jobs']); assert.ok(port); resolve(port); }
          catch (error) { reject(error); }
        }
      });
    });
    const local = 'http://127.0.0.1:' + port;
    await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
    for (const host of ['localhost', '127.0.0.1:' + port, '[::1]:' + port, 'fixture.invalid']) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        http.get(local + '/api/health', { headers: { Host: host } }, (res) => { res.resume(); resolve(res.statusCode); }).once('error', reject);
      });
      assert.equal(status, host === 'fixture.invalid' ? 400 : 200);
    }
    for (const route of ['/media/fixture.svg', '/exports/fixture.html', '/media/fixture.mp4', '/uploads/missing']) {
      const res = await localFetch(local + route);
      assert.equal(res.status, route.startsWith('/uploads/') ? 404 : 200);
      assert.match(res.headers.get('content-security-policy') || '', /^sandbox\b/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      if (route.endsWith('.mp4')) assert.equal(res.headers.get('content-type'), 'video/mp4');
      if (/\.(svg|html)$/.test(route)) {
        assert.equal(res.headers.get('content-disposition'), 'attachment');
        assert.equal(res.headers.get('content-type'), 'application/octet-stream');
      }
      await res.arrayBuffer();
    }
    const bad = await localFetch(local + '/api/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: '{"fixture":"' + sentinel + '",}' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.text()).includes(sentinel), false);
  } finally {
    child.kill();
    await closed;
  }
  assert.ok(output.includes('[http] Request failed (HTTP 400).'));
  assert.equal(output.includes(sentinel), false);
});
