import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { DEFAULT_CAPTION_APPEARANCE, type CaptionLayerExportResult, type CaptionProject, type ExportEvidenceFormat,
  type ProcessingJob, type VideoExportFontCapability } from '@kcs/shared';
import type { CaptionLayerRenderer } from '../apps/server/src/services/caption-layer-types.js';
import type { CaptionLayerPublication } from '../apps/server/src/services/export-publication.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-caption-layer-jobs-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
process.env.GEMINI_API_KEY = '';

const analyticsSpyUrl = `data:text/javascript,${encodeURIComponent(`
  export const calls = [];
  export const captureAnalytics = (...args) => { calls.push(args); };
  export const analyticsBuckets = { captions: String, durationSeconds: String, milliseconds: String };
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './analytics.js' && context.parentURL?.includes('/services/job-store.')) {
      return { url: analyticsSpyUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { calls: analyticsCalls } = await import(analyticsSpyUrl) as { calls: unknown[][] };
const { config } = await import('../apps/server/src/config.js');
const { store } = await import('../apps/server/src/services/store.js');
const { jobStore, setCaptionLayerRendererForTest } = await import('../apps/server/src/services/job-store.js');
const { cancelScheduledProjectPrewarm } = await import('../apps/server/src/services/prewarm.js');
const { createCaptionLayerRouter } = await import('../apps/server/src/routes/caption-layer.js');
const { default: captionHandoffRouter } = await import('../apps/server/src/routes/caption-handoff.js');
const { captionHandoffRevision } = await import('../apps/server/src/services/caption-handoff.js');
const { exportFingerprint, readExportEvidence, recordExportEvidence } = await import('../apps/server/src/services/export-evidence.js');
const { hashExportFile, isCaptionLayerPublication, isExportPublication } = await import('../apps/server/src/services/export-publication.js');
await jobStore.start();

const font: VideoExportFontCapability = { name: 'Kantumruy Pro', source: 'studio-imported', available: true, boldAvailable: true };
const appearance = { ...DEFAULT_CAPTION_APPEARANCE, fontFamily: font.name, bold: false };
let probeShaping = async () => true;
let listFonts = async () => [font];
const app = express();
app.use(express.json());
app.use('/layer', createCaptionLayerRouter({ probeShaping: () => probeShaping(), listFonts: () => listFonts() }));
app.use('/handoff', captionHandoffRouter);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

after(async () => {
  setCaptionLayerRendererForTest();
  hooks.deregister();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

const createdAt = '2026-11-14T00:00:00.000Z';
async function project(id: string, overrides: Partial<CaptionProject> = {}) {
  await store.upsert({
    id, title: id, createdAt, updatedAt: createdAt, mode: 'phrase', transcript: null,
    media: { filename: 'fixture.mp4', originalName: 'fixture.mp4', size: 42, mimeType: 'video/mp4', url: '/media/fixture.mp4' },
    captions: [{ id: 'cue', text: 'ខ្មែរ', startMs: 100, endMs: 700, approved: true }],
    captionAppearance: appearance, ...overrides,
  });
  cancelScheduledProjectPrewarm(id);
  return (await store.get(id))!;
}

function post(saved: CaptionProject, overrides: Record<string, unknown> = {}) {
  const expectedRevision = 'expectedRevision' in overrides ? overrides.expectedRevision : captionHandoffRevision(saved);
  return fetch(`${base}/layer/${saved.id}/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      expectedMedia: { filename: saved.media.filename, size: saved.media.size },
      expectedRevision, ...overrides,
    }),
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return;
    await new Promise<void>((done) => setTimeout(done, 20));
  }
  assert.fail('Timed out waiting for a job state');
}

const bytes = Buffer.from('synthetic verified output');
function layerResult(filename: string): CaptionLayerExportResult {
  return { filename, url: `/exports/${encodeURIComponent(filename)}`, sizeBytes: bytes.length, width: 160, height: 90,
    frameRate: 25, frameRateNum: 25, frameRateDen: 1, frameCount: 25, uniqueStates: 2, durationMs: 1000,
    codec: 'png', container: 'mov', createdAt };
}

const publishLayer: CaptionLayerRenderer = (saved, _captions, _appearance, callbacks) => publishFixture(saved, `${saved.id} ខ្មែរ.mov`, callbacks);

async function publishFixture(saved: CaptionProject, filename: string, callbacks: Parameters<CaptionLayerRenderer>[3]) {
  await fs.mkdir(config.exportDir, { recursive: true });
  const result = layerResult(filename);
  const final = path.join(config.exportDir, result.filename);
  const partial = `${final}.partial`;
  try {
    await fs.writeFile(partial, bytes);
    const { sha256 } = await hashExportFile(partial);
    await callbacks!.beforePublish!(result, sha256);
    const rows = JSON.parse(await fs.readFile(config.jobsFile, 'utf8'));
    const owner = rows.find((row: ProcessingJob) => row.projectId === saved.id && row.status === 'running');
    assert.deepEqual(owner?.payload.captionLayerPublication.result, result);
    assert.equal(owner.payload.captionLayerPublication.sha256, sha256);
    await assert.rejects(fs.stat(final), { code: 'ENOENT' });
    assert.equal(callbacks!.shouldCancel!(), false);
    await fs.rename(partial, final);
    return result;
  } finally { await fs.rm(partial, { force: true }); }
}

test('admission rejects missing basis, missing project, unsuitable captions, stale basis and unavailable shaping or font', async () => {
  const video = await project('regular');
  const audio = await project('audio', { media: { ...video.media, filename: 'fixture.wav', originalName: 'fixture.wav', mimeType: 'audio/wav' } });
  const empty = await project('empty', { captions: [{ ...video.captions[0], text: '  ' }] });
  const collapsed = await project('collapsed', { captions: [{ ...video.captions[0], startMs: 100, endMs: 103 }] });
  assert.equal((await post(video, { expectedMedia: undefined })).status, 428);
  assert.equal((await post(video, { expectedRevision: undefined })).status, 428);
  assert.equal((await post({ ...video, id: 'absent' })).status, 404);
  assert.equal((await post(audio)).status, 400);
  assert.equal((await post(empty, { expectedRevision: 'a'.repeat(64) })).status, 400);
  const badTiming = await post(collapsed);
  assert.equal(badTiming.status, 400);
  assert.match((await badTiming.json()).error, /collapses on the 10 ms ASS timing grid/);
  assert.equal((await post(video, { expectedRevision: 'a'.repeat(64) })).status, 409);
  assert.equal((await post(video, { expectedMedia: { filename: video.media.filename, size: 43 } })).status, 409);
  try {
    probeShaping = async () => false;
    assert.equal((await post(video)).status, 503);
    probeShaping = async () => true;
    listFonts = async () => [];
    const missingFont = await post(video);
    assert.equal(missingFont.status, 400);
    assert.equal((await missingFont.json()).code, 'font-unavailable');
  } finally { probeShaping = async () => true; listFonts = async () => [font]; }
  assert.deepEqual(await jobStore.list(), []);
});

test('rechecks the reviewed revision under the project write lock after asynchronous checks', async () => {
  const saved = await project('stale-during-probe');
  probeShaping = async () => {
    await store.upsert({ ...saved, captions: [{ ...saved.captions[0], text: 'Saved during probe' }] });
    cancelScheduledProjectPrewarm(saved.id);
    return true;
  };
  try {
    assert.equal((await post(saved)).status, 409);
    assert.deepEqual(await jobStore.list(saved.id), []);
  } finally { probeShaping = async () => true; }
});

test('accepts the revision from the handoff summary when it incorporates probed source duration', { timeout: 30_000 }, async () => {
  await fs.mkdir(config.uploadDir, { recursive: true });
  const filename = 'summary-duration.mp4';
  const input = path.join(config.uploadDir, filename);
  execFileSync(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    'color=s=160x90:r=25:d=1', '-threads', '1', '-c:v', 'mpeg4', input], { timeout: 15_000, windowsHide: true });
  const size = (await fs.stat(input)).size;
  const saved = await project('summary-duration', {
    media: { filename, originalName: filename, mimeType: 'video/mp4', size, url: `/media/${filename}` },
    transcript: { language: 'km', fullText: '', segments: [], timing: {
      engine: 'kfa-local', provider: 'local', model: 'fixture', sttTranscript: '', audioDurationMs: 700,
      totalTokens: 0, anchoredTokens: 0, interpolatedTokens: 0, lowConfidenceTokens: 0, alignmentCoverage: 0, meanAlignmentScore: 0,
    } },
  });
  const reply = await fetch(`${base}/handoff/${saved.id}/summary`);
  assert.equal(reply.status, 200);
  const summary = await reply.json();
  assert.equal(summary.durationMs, 1000);
  assert.notEqual(summary.revision, captionHandoffRevision(saved));
  setCaptionLayerRendererForTest(publishLayer);
  try {
    const accepted = await post(saved, { expectedRevision: summary.revision });
    assert.equal(accepted.status, 202);
    await waitFor(() => !jobStore.hasAnyActive());
    const job = await jobStore.get((await accepted.json()).id);
    assert.equal(job?.status, 'completed');
  } finally { setCaptionLayerRendererForTest(); }
  assert.deepEqual(analyticsCalls, []);
});

test('shares the video lane, rejects competing exports, preserves the accepted snapshot and reports progress', { timeout: 30_000 }, async (t) => {
  const saved = await project('layer-lane');
  const video = await project('video-lane');
  const entered = deferred();
  const release = deferred();
  let videoWorkerStarts = 0;
  let layerWorkerStarts = 0;
  const originalGetMedia = store.getMedia;
  t.mock.method(store, 'getMedia', async (id: string) => {
    if (id === video.id) videoWorkerStarts += 1;
    return originalGetMedia(id);
  });
  setCaptionLayerRendererForTest(async (...args) => {
    layerWorkerStarts += 1;
    await args[3]!.onProgress!(42, 'Painting caption layer');
    entered.resolve();
    await release.promise;
    assert.deepEqual(args[1], saved.captions);
    assert.deepEqual(args[2], appearance);
    return publishLayer(...args);
  });
  let id = '';
  try {
    const responses = await Promise.all([post(saved), post(saved)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [202, 409]);
    const job: ProcessingJob = await responses.find((response) => response.status === 202)!.json();
    assert.equal(job.type, 'export-caption-layer');
    id = job.id;
    await entered.promise;
    assert.equal((await jobStore.get(id))?.stage, 'caption-layer');
    assert.equal((await jobStore.get(id))?.progress, 42);
    assert.equal(jobStore.hasActiveCaptionJobForProject(saved.id), false);
    await assert.rejects(jobStore.create('export-video', saved.id, {}), /already active/i);
    const queuedVideo = await jobStore.create('export-video', video.id, {});
    assert.equal(queuedVideo.status, 'queued');
    assert.equal(videoWorkerStarts, 0);
    assert.equal((await post(video)).status, 409);
    const edited = await store.upsert({ ...saved, captions: [{ ...saved.captions[0], text: 'Edited during export' }] });
    cancelScheduledProjectPrewarm(saved.id);
    const captionJob = await jobStore.create('transcribe', saved.id, { rebuildTimingRevision: edited.updatedAt });
    await waitFor(async () => (await jobStore.get(captionJob.id))?.status === 'failed');
    assert.equal((await jobStore.get(id))?.status, 'running');
  } finally {
    release.resolve();
    await waitFor(() => !jobStore.hasAnyActive());
    setCaptionLayerRendererForTest();
  }
  assert.equal(layerWorkerStarts, 1);
  assert.equal(videoWorkerStarts, 1);
  const job = await jobStore.get(id);
  assert.equal(job?.status, 'completed');
  assert.equal(job.message, 'Caption layer export is ready.');
  assert.deepEqual(job.resultCaptionLayer, layerResult(`${saved.id} ខ្មែរ.mov`));
  assert.equal(job.resultExport, undefined);
  assert.equal(job.exportContentFingerprint, exportFingerprint(saved, 'caption-layer'));
  assert.equal((await readExportEvidence(saved.id))[0]?.fingerprint, job.exportContentFingerprint);
  assert.equal((await readExportEvidence(saved.id))[0]?.format, 'caption-layer');
  const rows = JSON.parse(await fs.readFile(config.jobsFile, 'utf8'));
  assert.equal(rows.find((row: ProcessingJob) => row.id === id).payload.exportCaptions, undefined);
  assert.deepEqual(analyticsCalls.splice(0).map(([event, properties]) =>
    [event, (properties as { job_type: string }).job_type]), [['generation_started', 'transcribe'], ['generation_failed', 'transcribe']]);

  const otherFormats: ExportEvidenceFormat[] = ['srt', 'vtt', 'ttml', 'word-srt', 'word-vtt', 'ass', 'data', 'bundle', 'video'];
  const caption = { ...saved.captions[0], text: 'Hello' };
  const timed: CaptionProject = { ...saved, captions: [{ ...caption, wordTiming: { version: 1, text: caption.text, words: [
    { id: 'word', startOffset: 0, endOffset: 5, startMs: caption.startMs, endMs: caption.endMs, source: 'manual' },
  ] } }] };
  for (const format of otherFormats) assert.equal(await recordExportEvidence(timed, format), true, format);
  assert.equal((await readExportEvidence(saved.id)).length, 10);
});

test('caption layer and legacy video publication validators enforce their own filename and result contracts', () => {
  const owner = { id: 'job', projectId: 'fixture', sourceMediaFilename: 'fixture.mp4', sourceMediaSize: 42 };
  const receipt = { version: 1, jobId: owner.id, projectId: owner.projectId, sourceMediaFilename: owner.sourceMediaFilename,
    sourceMediaSize: owner.sourceMediaSize, sha256: 'a'.repeat(64), contentFingerprint: 'b'.repeat(64) };
  const layer = { ...receipt, kind: 'caption-layer', result: layerResult('overlay.mov') };
  const video = { ...receipt, result: { ...layerResult('burned.mp4'), videoCodec: 'h264', encoder: 'libx264', audioCodec: null } };
  assert.equal(isCaptionLayerPublication(layer, owner), true);
  assert.equal(isExportPublication(video, owner), true);
  assert.equal(isExportPublication({ ...video, result: { ...video.result, filename: 'burned.mov', url: '/exports/burned.mov' } }, owner), false);
  assert.equal(isCaptionLayerPublication({ ...layer, result: layerResult('overlay.mp4') }, owner), false);
  assert.equal(isCaptionLayerPublication({ ...layer, result: layerResult('../outside.mov') }, owner), false);
  assert.equal(isCaptionLayerPublication({ ...layer, result: { ...layer.result, filename: '\ud800.mov' } }, owner), false);
  assert.equal(isCaptionLayerPublication(layer, { ...owner, sourceMediaSize: 43 }), false);
  for (const changed of [{ uniqueStates: 0 }, { frameCount: 1.5 }, { frameRateNum: 0 }, { frameRateDen: -1 },
    { frameRate: Infinity }, { sizeBytes: 0 }, { durationMs: -1 }, { createdAt: 'invalid' }, { codec: 'h264' }, { container: 'mp4' }]) {
    assert.equal(isCaptionLayerPublication({ ...layer, result: { ...layer.result, ...changed } }, owner), false);
  }
});

test('a failed durable publication intent leaves no final caption layer and sends no analytics', { timeout: 15_000 }, async (t) => {
  const saved = await project('intent-write-failure');
  const originalRename = fs.rename;
  let failedIntents = 0;
  t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
    if (to === config.jobsFile) {
      const rows = JSON.parse(await fs.readFile(from, 'utf8'));
      if (rows.some((row: { projectId: string; payload: { captionLayerPublication?: CaptionLayerPublication } }) =>
        row.projectId === saved.id && row.payload.captionLayerPublication)) {
        failedIntents += 1;
        throw new Error('Synthetic receipt persistence failure');
      }
    }
    return originalRename(from, to);
  });
  setCaptionLayerRendererForTest(publishLayer);
  try {
    const response = await post(saved);
    assert.equal(response.status, 202);
    const { id } = await response.json();
    await waitFor(() => !jobStore.hasAnyActive());
    assert.equal(failedIntents, 1);
    assert.equal((await jobStore.get(id))?.status, 'failed');
    assert.deepEqual(await readExportEvidence(saved.id), []);
    await assert.rejects(fs.stat(path.join(config.exportDir, `${saved.id} ខ្មែរ.mov`)), { code: 'ENOENT' });
    assert.deepEqual(analyticsCalls, []);
  } finally { setCaptionLayerRendererForTest(); }
});

test('startup recovers exact MOV bytes, quarantines tampering and resumes missing or interrupted publications explicitly', { timeout: 30_000 }, async () => {
  const saved = await project('recovery');
  const fingerprint = exportFingerprint(saved, 'caption-layer');
  const prototype = { type: 'export-caption-layer', projectId: saved.id, projectTitle: saved.title, createdAt, updatedAt: createdAt,
    status: 'running', progress: 99, stage: 'caption-layer', message: 'Finishing', canResume: false };
  const rows = [];
  for (const id of ['verified', 'tampered', 'missing', 'interrupted']) {
    const result = layerResult(`${id}.mov`);
    const filename = path.join(config.exportDir, result.filename);
    if (id === 'verified') await fs.writeFile(filename, bytes);
    if (id === 'tampered') await fs.writeFile(filename, Buffer.alloc(bytes.length, 10));
    const sha256 = (await hashExportFile(path.join(config.exportDir, 'verified.mov'))).sha256;
    const captionLayerPublication: CaptionLayerPublication | undefined = id === 'interrupted' ? undefined : {
      version: 1, kind: 'caption-layer', jobId: id, projectId: saved.id, sourceMediaFilename: saved.media.filename,
      sourceMediaSize: saved.media.size, result, sha256, contentFingerprint: fingerprint,
    };
    rows.push({ ...prototype, id, payload: { exportCaptions: saved.captions, exportAppearance: appearance,
      exportMediaFilename: saved.media.filename, exportMediaSize: saved.media.size, captionLayerPublication } });
  }
  await fs.writeFile(config.jobsFile, JSON.stringify(rows));
  // Reinitialize the job store against the same on-disk Activity snapshot.
  const restartUrl = new URL('../apps/server/src/services/job-store.ts?restart', import.meta.url);
  const restarted: typeof import('../apps/server/src/services/job-store.js') = await import(restartUrl.href);
  let resumes = 0;
  restarted.setCaptionLayerRendererForTest(async (source, captions, style, callbacks) => {
    const receiptRows = JSON.parse(await fs.readFile(config.jobsFile, 'utf8'));
    assert.equal(receiptRows.find((row: ProcessingJob) => row.status === 'running')?.payload.captionLayerPublication, undefined);
    assert.deepEqual(captions, saved.captions);
    assert.deepEqual(style, appearance);
    return publishFixture(source, `resumed-${++resumes}.mov`, callbacks);
  });
  try {
    await restarted.jobStore.start();
    await waitFor(async () => !(await restarted.jobStore.list()).some((row) => row.stage === 'checking-export-completion'));
    const verified = await restarted.jobStore.get('verified');
    assert.equal(verified?.status, 'completed');
    assert.deepEqual(verified.resultCaptionLayer, layerResult('verified.mov'));
    assert.equal(verified.exportContentFingerprint, fingerprint);
    assert.equal((await restarted.jobStore.get('tampered'))?.stage, 'export-completion-uncertain');
    await assert.rejects(restarted.jobStore.resume('tampered'), /may already have finished/);
    assert.equal(resumes, 0);
    for (const id of ['missing', 'interrupted']) {
      const job = await restarted.jobStore.get(id);
      assert.equal(job?.status, 'interrupted');
      assert.equal(job.canResume, true);
      await restarted.jobStore.resume(id);
      await waitFor(() => !restarted.jobStore.hasAnyActive());
      assert.equal((await restarted.jobStore.get(id))?.status, 'completed');
    }
    assert.equal(resumes, 2);
    assert.deepEqual(analyticsCalls, []);
  } finally { restarted.setCaptionLayerRendererForTest(); }
});
