import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import express from 'express';
import { DEFAULT_CAPTION_APPEARANCE, exportContentBasis, resolveCaptionWordTiming, type CaptionProject, type CaptionSegment, type TimedToken, type TranscriptionContext } from '@kcs/shared';
import type { GoogleGenAI } from '@google/genai';

const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'studio-pipeline-audit-'));
Object.assign(process.env, {
  STHANG_STUDIO_STATE_ROOT: root, STHANG_STUDIO_ENV_FILE: path.join(root, 'unused.env'),
  LOCALAPPDATA: root, XDG_CONFIG_HOME: root, GEMINI_API_KEY: '', GOOGLE_API_KEY: '',
  STHANG_ANALYTICS_ENDPOINT: '', STHANG_CONTRIBUTION_ENDPOINT: '', LOCAL_WHISPER_LANGUAGE: 'km',
});
const { config } = await import('../apps/server/src/config.js');
const { store } = await import('../apps/server/src/services/store.js');
const { cancelScheduledProjectPrewarm } = await import('../apps/server/src/services/prewarm.js');
const { proposalStore } = await import('../apps/server/src/services/proposal-store.js');
const { writeStageCache, readStageCache, projectCacheDir } = await import('../apps/server/src/services/cache.js');
const { distributeCaptionWording, preserveCaptionLocks } = await import('../apps/server/src/services/caption-locks.js');
const { rebuildDiagnostics } = await import('../apps/server/src/services/transcript.js');
const { profileStore } = await import('../apps/server/src/services/profile-store.js');
const gemini = await import('../apps/server/src/services/gemini.js');
const cue = (id: string, text: string, startMs: number, endMs: number): CaptionSegment => ({ id, text, startMs, endMs });
const words = (captions: CaptionSegment[]): TimedToken[] => captions.map((caption, index) => ({
  ...caption, spaceBefore: index > 0, timingSource: 'stt', alignmentScore: 1,
}));
const diagnostics = { engine: 'kfa-local', provider: 'local', model: 'local', directAlignment: true,
  sttTranscript: '', audioDurationMs: 3000, totalTokens: 3, anchoredTokens: 3, interpolatedTokens: 0,
  lowConfidenceTokens: 0, alignmentCoverage: 1, meanAlignmentScore: 1 } as const;
const original = [cue('a', 'one', 0, 900), cue('b', 'two', 1000, 1900), cue('c', 'three', 2000, 3000)];
const proposed = original.map((c, i) => ({ ...c, id: 'p' + i, text: ['first', 'second', 'third'][i] }));
function transcript(tokens: TimedToken[]) {
  return { language: 'km', fullText: tokens.map((word) => word.text).join(' '), tokens, segments: [], timing: diagnostics };
}
async function seed(id: string, captions = original, tokens = words(captions)) {
  const project: CaptionProject = { id, title: id, mode: 'word', createdAt: '2026-01-01', updatedAt: '2026-01-01',
    captions, transcript: transcript(tokens), media: { filename: id + '.wav', size: 44, mimeType: 'audio/wav', originalName: 'fixture.wav', url: '' } };
  const saved = await store.upsert(project);
  cancelScheduledProjectPrewarm(id);
  return saved;
}

// The expensive boundaries in this one child use deterministic audio, wording and
// acoustic evidence. The real selection, proposal store, job controls and project
// transaction execute normally, with no provider or local model process.
const child = process.argv.includes('--pipeline-fixture');
let failedVariant = '';
let useFallbackTiming = false;
let customAlignWords: ((text: string) => Array<{ text: string; startMs: number; endMs: number; confidence: number }>) | undefined;
let listens = 0;
const listenContexts: TranscriptionContext[] = [];
const alignmentInputs: string[] = [];
let alignmentGate: (() => Promise<void>) | undefined;
function holdNextAlignment() {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  alignmentGate = () => { entered.resolve(); return release.promise; };
  return { entered: entered.promise, release: release.resolve };
}
if (child) {
  const moduleURL = (name: string) => new URL('../apps/server/src/services/' + name + '.ts', import.meta.url).href;
  mock.module(moduleURL('gemini'), { namedExports: { ...gemini, transcribeTextWithGemini: async (_: string, context: TranscriptionContext, guidance?: { variant: string }) => {
    listens++;
    listenContexts.push(structuredClone(context));
    if (guidance?.variant === failedVariant) throw new Error('synthetic-private-provider-detail');
    const text = guidance?.variant === 'contextual' ? 'strong' : 'weak';
    return { language: 'km', fullText: text, alignmentText: text, textModel: 'fixture', fallbackUsed: false,
      attempts: 1, contextMode: 'full', nativeVocabularyBias: false, descriptionHintsUsed: 0, vocabularyTerms: [] };
  } } });
  const cache = await import('../apps/server/src/services/cache.js');
  mock.module(moduleURL('cache'), { namedExports: { ...cache, ensureNormalizedAudio: async () => ({
    dir: root, outputPath: path.join(root, 'fixture.wav'), durationMs: 3000, fingerprint: 'fixture', cachedAt: '2026-01-01',
  }) } });
  const media = await import('../apps/server/src/services/media.js');
  mock.module(moduleURL('media'), { namedExports: { ...media, makeAudioChunk: async () => {} } });
  const local = await import('../apps/server/src/services/local-timing.js');
  mock.module(moduleURL('local-timing'), { namedExports: { ...local, alignTimingLocally: async (_: string, _dir: string, text: string) => {
    alignmentInputs.push(text);
    const gate = alignmentGate;
    alignmentGate = undefined;
    await gate?.();
    return { ...diagnostics, ...(useFallbackTiming ? { engine: 'faster-whisper-local', directAlignment: false, model: 'fallback' } : {}),
      transcript: text, words: customAlignWords
        ? customAlignWords(text)
        : text.trim().split(/\s+/u).map((word, i) =>
          ({ text: word, startMs: i * 500 + 80, endMs: i * 500 + 460, confidence: text === 'strong' ? 0.99 : 0.01 })) };
  } } });
  const settings = await import('../apps/server/src/services/generation-settings.js');
  mock.module(moduleURL('generation-settings'), { namedExports: { ...settings,
    resolveGenerationSettings: async () => {
      if (process.argv.at(-1) === 'local-rebuild') throw new Error('Local alignment unexpectedly requested AI settings');
      return { model: 'fixture', fallbackModel: '', configured: true };
    } } });
}
const pipeline = await import('../apps/server/src/services/project-processing.js');
function proposalFixture(project: CaptionProject, slots = proposed, startMs = 0, endMs = 3000, tokens = words(slots)) {
  const id = project.id + '-proposal';
  return { summary: { id, projectId: project.id, projectTitle: project.title, createdAt: project.updatedAt,
    expiresAt: new Date(Date.now() + 3600000).toISOString(), startMs, endMs, lockedCaptionsPreserved: 0, unchangedCount: 0,
    changes: [], currentCaptions: project.captions, proposedCaptions: slots, passNumber: 1, strategy: 'standard' as const },
    sourceUpdatedAt: project.updatedAt, sourceStateKey: pipeline.proposalStateKey(project), originalCaptions: project.captions,
    proposedCaptions: slots, proposedTokens: tokens, proposedTranscript: transcript(tokens), proposedTiming: diagnostics,
    context: project.transcriptionContext };
}

async function proposal(...args: Parameters<typeof proposalFixture>) {
  const value = proposalFixture(...args);
  await proposalStore.save(value);
  return value.summary.id;
}

async function editedLegacyProject(id: string) {
  const project = await seed(id, [
    cue('edited', 'Saved  edit', 0, 980),
    { ...cue('locked', 'Keep', 1100, 1450), textLocked: true, timingLocked: true, approved: true },
    { ...cue('text-lock', 'Also locked', 1530, 2800), textLocked: true },
  ], words(original));
  project.transcript!.timing = { ...diagnostics, engine: 'google-cloud-stt-v2', provider: 'google-cloud' };
  return store.upsert(project);
}

async function queueScenario(scenario: string) {
  const saved = { description: 'Before', vocabulary: ['Old'] };
  const newer = { description: 'New', vocabulary: ['New'] };
  const empty = { description: '', vocabulary: [] };
  const legacy = await editedLegacyProject('edited-legacy');
  const legacyJob = await seed('old-payload');
  if (scenario === 'glossary') {
    await store.upsert({ ...legacyJob, transcriptionContext: newer });
    // A real serialized pre-upgrade row has an execution input but no record
    // of whether that input was explicitly submitted or read from the project.
    const interrupted = { id: 'old-job', type: 'transcribe', projectId: legacyJob.id,
      projectTitle: legacyJob.title, createdAt: legacyJob.createdAt, updatedAt: legacyJob.updatedAt, progress: 0,
      status: 'interrupted', stage: 'interrupted', canResume: true, message: '', payload: { transcriptionContext: saved,
        sourceMediaFilename: legacyJob.media.filename, sourceMediaSize: legacyJob.media.size } };
    const resumed = await store.upsert({ ...await seed('resumed'), transcriptionContext: newer });
    await fs.writeFile(config.jobsFile, JSON.stringify([interrupted, { ...interrupted, id: 'resumed-job', projectId: resumed.id,
      payload: { ...interrupted.payload, sourceMediaFilename: resumed.media.filename,
        transcriptionContext: empty, contextAdmission: { saved, explicit: true } } }]));
  }
  const { jobStore } = await import('../apps/server/src/services/job-store.js');
  await jobStore.start();
  const { historyStore } = await import('../apps/server/src/services/history-store.js');
  const { setTimeout: delay } = await import('node:timers/promises');
  async function terminal(id: string) {
    for (const deadline = Date.now() + 8000; Date.now() < deadline; ) {
      const job = await jobStore.get(id);
      if (job && !['queued', 'running'].includes(job.status)) return job;
      await delay(5);
    }
    throw new Error('Job did not reach a terminal state');
  }
  const rebuild = (project: CaptionProject) => jobStore.create('transcribe', project.id, { rebuildTimingRevision: project.updatedAt });
  if (scenario === 'local-rebuild') {
    const app = express().use(express.json()).use('/jobs', (await import('../apps/server/src/routes/jobs.js')).default);
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const post = (basis: object) => fetch(`http://127.0.0.1:${address.port}/jobs/rebuild-timing`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId: legacy.id, ...basis }),
      });
      const expectedMedia = { filename: legacy.media.filename, size: legacy.media.size };
      assert.equal((await post({ expectedMedia })).status, 428);
      assert.equal((await post({ expectedMedia, expectedUpdatedAt: 'older revision' })).status, 409);
      assert.equal((await post({ expectedUpdatedAt: legacy.updatedAt, expectedMedia: { ...expectedMedia, size: 999 } })).status, 409);
      const accepted = await post({ expectedMedia, expectedUpdatedAt: legacy.updatedAt });
      assert.equal(accepted.status, 202);
      assert.equal((await terminal((await accepted.json()).id)).status, 'completed');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    const result = (await store.get(legacy.id))!;
    assert.deepEqual(alignmentInputs, ['Saved  edit\nKeep\nAlso locked']);
    assert.deepEqual(result.captions.map(c => [c.id, c.text, c.textLocked, c.timingLocked]), legacy.captions.map(c => [c.id, c.text, c.textLocked, c.timingLocked]));
    assert.deepEqual(result.captions[1], legacy.captions[1]);
    assert.deepEqual(result.captions.map(c => [c.startMs, c.endMs]), [[80, 960], [1100, 1450], [1580, 2460]]);
    assert.equal(result.transcript?.timing?.engine, 'kfa-local');
    assert.equal(result.transcript?.timing?.provider, 'local');
    assert.equal(result.transcript?.timing?.totalTokens, 5);
    assert.equal(result.transcript?.tokens?.map(t => t.text).join(' '), 'Saved edit Keep Also locked');
    assert.equal(result.captions[0].wordTiming?.text, 'Saved  edit');
    const history = await historyStore.list(legacy.id);
    assert.equal(history.length, 1);
    assert.deepEqual((await historyStore.get(legacy.id, history[0].id, legacy.media))?.snapshot, JSON.parse(JSON.stringify(legacy)));
    const oldClient = await editedLegacyProject('old-client');
    useFallbackTiming = true;
    assert.equal((await terminal((await jobStore.create('transcribe', oldClient.id, { force: true })).id)).status, 'completed');
    assert.equal((await store.get(oldClient.id))?.transcript?.timing?.engine, 'faster-whisper-local');
    useFallbackTiming = false;

    // Unlocked neighbors must clamp instead of encroaching into a timing-locked
    // caption, keeping every non-overlapping pair separated and word timing valid.
    const clampedProject = await seed('locked-clamp', [
      cue('left', 'One two', 0, 900),
      { ...cue('mid', 'Lock', 1000, 1400), timingLocked: true, approved: true },
      cue('right', 'Three four', 1500, 2600),
    ], words(original));
    clampedProject.transcript!.timing = { ...diagnostics, engine: 'google-cloud-stt-v2', provider: 'google-cloud' };
    const savedClamped = await store.upsert(clampedProject);
    customAlignWords = () => [
      { text: 'One', startMs: 100, endMs: 650, confidence: 0.99 },
      { text: 'two', startMs: 700, endMs: 1180, confidence: 0.99 },
      { text: 'Lock', startMs: 1190, endMs: 1280, confidence: 0.99 },
      { text: 'Three', startMs: 1290, endMs: 1800, confidence: 0.99 },
      { text: 'four', startMs: 1850, endMs: 2500, confidence: 0.99 },
    ];
    try {
      assert.equal((await terminal((await rebuild(savedClamped)).id)).status, 'completed');
    } finally { customAlignWords = undefined; }
    const clampedResult = (await store.get(savedClamped.id))!;
    assert.deepEqual(clampedResult.captions[1], savedClamped.captions[1]);
    assert.deepEqual(clampedResult.captions.map(c => [c.startMs, c.endMs]), [[100, 1000], [1000, 1400], [1400, 2500]]);
    for (const row of [clampedResult.captions[0], clampedResult.captions[2]]) {
      assert.notEqual(resolveCaptionWordTiming(row).state, 'stale');
      assert.ok(row.wordTiming?.words.every(w => w.startMs === null || (w.startMs >= row.startMs && w.endMs! <= row.endMs)));
    }

    // When local alignment lands wholly inside a timing-locked neighbor, keep
    // the displaced caption at its saved bounds and keep earlier unlocked rows
    // clear of that preserved span too.
    const displacedProject = await seed('locked-displaced', [
      cue('first', 'First', 0, 600),
      cue('second', 'Second', 650, 950),
      { ...cue('lock', 'Lock', 1000, 1400), timingLocked: true, approved: true },
    ], words(original));
    displacedProject.transcript!.timing = { ...diagnostics, engine: 'google-cloud-stt-v2', provider: 'google-cloud' };
    const savedDisplaced = await store.upsert(displacedProject);
    customAlignWords = () => [
      { text: 'First', startMs: 100, endMs: 800, confidence: 0.99 },
      { text: 'Second', startMs: 1050, endMs: 1350, confidence: 0.99 },
      { text: 'Lock', startMs: 1400, endMs: 1700, confidence: 0.99 },
    ];
    try {
      assert.equal((await terminal((await rebuild(savedDisplaced)).id)).status, 'completed');
    } finally { customAlignWords = undefined; }
    const displacedResult = (await store.get(savedDisplaced.id))!;
    assert.deepEqual(displacedResult.captions[1], savedDisplaced.captions[1]);
    assert.deepEqual(displacedResult.captions[2], savedDisplaced.captions[2]);
    assert.deepEqual(displacedResult.captions.map(c => [c.startMs, c.endMs]), [[100, 650], [650, 950], [1000, 1400]]);
    assert.equal(listens, 0);
    return;
  }
  const gate = holdNextAlignment();
  const running = await rebuild(legacy);
  await gate.entered;
  try {
    if (scenario === 'rebuild-races') {
      const edited = await editedLegacyProject('queued-edit'), cancelled = await editedLegacyProject('queued-cancel');
      const stale = await rebuild(edited), stopped = await rebuild(cancelled);
      await jobStore.cancel(stopped.id);
      async function edit(project: CaptionProject) {
        return store.upsert({ ...project, captions: project.captions.map((c, i) => i === 0 ? { ...c, text: 'Newer wording' } : c) });
      }
      const newRunning = await edit(legacy), newQueued = await edit(edited);
      gate.release();
      for (const id of [running.id, stale.id]) {
        const job = await terminal(id);
        assert.equal(job.status, 'failed'); assert.equal(job.canResume, false);
        await assert.rejects(jobStore.resume(id), pipeline.StaleProjectRevisionError);
      }
      assert.equal((await terminal(stopped.id)).status, 'cancelled');
      assert.deepEqual(alignmentInputs, ['Saved  edit\nKeep\nAlso locked']);
      for (const latest of [newRunning, newQueued, cancelled]) {
        assert.deepEqual(await store.get(latest.id), latest);
        assert.deepEqual(await historyStore.list(latest.id), []);
      }
      const atCommit = Promise.withResolvers<void>(), releaseCommit = Promise.withResolvers<void>();
      const checkpoint = mock.method(historyStore, 'checkpoint', async () => { atCommit.resolve(); await releaseCommit.promise; });
      try {
        const active = await rebuild(newRunning);
        await atCommit.promise;
        await jobStore.cancel(active.id);
        releaseCommit.resolve();
        assert.equal((await terminal(active.id)).status, 'cancelled');
        assert.deepEqual(await store.get(legacy.id), newRunning);
      } finally { releaseCommit.resolve(); checkpoint.mock.restore(); }
      assert.equal(listens, 0);
      return;
    }
    const project = await store.upsert({ ...await seed('omitted'), transcriptionContext: saved });
    const clear = await store.upsert({ ...await seed('clear'), transcriptionContext: saved });
    const range = await store.upsert({ ...await seed('range'), transcriptionContext: saved });
    const profile = await profileStore.get();
    mock.method(profileStore, 'get', async () => ({ ...profile, defaultVocabulary: ['Default'] }));
    const omitted = await jobStore.create('transcribe', project.id, {});
    const explicit = await jobStore.create('transcribe', clear.id, { transcriptionContext: empty });
    const proposed = await jobStore.create('regenerate-range', range.id, { startMs: 0, endMs: 3000 });
    assert.equal((await jobStore.get(omitted.id))?.status, 'queued');
    await store.upsert({ ...project, transcriptionContext: newer });
    await store.upsert({ ...range, transcriptionContext: newer });
    const duplicate = await jobStore.createWithDisposition('transcribe', project.id, { transcriptionContext: saved });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.job.id, omitted.id, 'the saved publication baseline is separate from the paid input identity');
    await jobStore.resume('old-job');
    await jobStore.resume('resumed-job');
    gate.release();
    for (const id of [omitted.id, explicit.id, proposed.id, 'old-job', 'resumed-job']) assert.equal((await terminal(id)).status, 'completed');
    assert.deepEqual(listenContexts.map(c => c.vocabulary), [['Old', 'Default'], ['Default'], ['Old', 'Default'], ['Old', 'Default'], ['Default']]);
    assert.deepEqual((await store.get(project.id))?.transcriptionContext, newer);
    assert.deepEqual((await store.get(clear.id))?.transcriptionContext, empty);
    const applied = await pipeline.applyRegenerationProposal(range.id, (await jobStore.get(proposed.id))!.proposalId!, 'all');
    assert.deepEqual(applied.transcriptionContext, newer);
    assert.deepEqual((await store.get(legacyJob.id))?.transcriptionContext, newer);
    assert.deepEqual((await store.get('resumed'))?.transcriptionContext, newer);
  } finally { gate.release(); }
}

if (child && process.argv.at(-1) !== '--pipeline-fixture') {
  try { await queueScenario(process.argv.at(-1)!); }
  finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); }
} else if (child) {
  try {
    const project = await seed('listens');
    const parent = await proposal(project);
    for (const missing of ['acoustic', 'contextual', '']) {
      failedVariant = missing;
      const result = await pipeline.refineRegenerationProposal(project.id, parent, { strategy: 'deep-verify' });
      const stored = (await proposalStore.get(result.id))!.summary;
      assert.equal(stored.candidates?.length, missing ? 1 : 2);
      if (missing) {
        assert.match(stored.selectedCandidateReason!, /only 1 of 2.*no two-pass comparison/i);
        assert.doesNotMatch(stored.selectedCandidateReason!, /private-provider/);
      } else {
        assert.equal(stored.candidates![0].selected, true);
        assert.equal(stored.candidates![0].text, 'strong');
        assert.ok(stored.candidates![0].advisoryScore > stored.candidates![1].advisoryScore);
      }
    }
    assert.equal(listens, 6);
    const legacy = await editedLegacyProject('legacy-range');
    const range = await pipeline.createRangeRegenerationProposal(legacy.id, 0, 1000, undefined);
    const partial = await pipeline.applyRegenerationProposal(legacy.id, range.id, 'all');
    assert.equal(partial.transcript?.timing?.engine, 'google-cloud-stt-v2');
    assert.deepEqual(partial.captions.find(c => c.id === 'locked'), legacy.captions[1]);
    const full = await pipeline.createRangeRegenerationProposal(legacy.id, 0, 3000, undefined);
    assert.equal((await proposalStore.get(full.id))!.proposedTranscript?.timing?.engine, 'kfa-local');
    const files = await fs.readdir(config.proposalDir);
    await assert.rejects(pipeline.createRangeRegenerationProposal(project.id, 0, 3000, undefined, undefined,
      { checkCancelled() {}, beforeCommit() { throw new Error('cancel at publication'); } }), /cancel at publication/);
    assert.deepEqual(await fs.readdir(config.proposalDir), files);
    const cacheDir = projectCacheDir(project.id);
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.mkdir(path.join(cacheDir, 'timing-stage.json')); // deny atomic replacement
    const before = listens;
    for (let i = 0; i < 2; i++) {
      const completed = await pipeline.transcribeProject(project.id, undefined);
      assert.equal(completed.captions[0].text, 'weak');
      assert.equal(completed.pipelineCache?.timingStageCachedAt, undefined);
    }
    assert.equal(listens - before, 2, 'a fresh full generation must request fresh wording');

    const { jobStore } = await import('../apps/server/src/services/job-store.js');
    await jobStore.start();
    const { historyStore } = await import('../apps/server/src/services/history-store.js');
    const { setTimeout: delay } = await import('node:timers/promises');
    async function finished(id: string) {
      const deadline = Date.now() + 5000;
      while (jobStore.hasAnyActive() && Date.now() < deadline) await delay(5);
      assert.equal(jobStore.hasAnyActive(), false);
      return (await jobStore.get(id))!;
    }
    const race = await seed('cancellation');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const checkpoint = mock.method(historyStore, 'checkpoint', async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      const job = await jobStore.create('transcribe', race.id, {});
      await entered.promise;
      await jobStore.cancel(job.id);
      release.resolve();
      assert.equal((await finished(job.id)).status, 'cancelled');
      assert.deepEqual((await store.get(race.id))?.captions, race.captions);
    } finally { release.resolve(); checkpoint.mock.restore(); }

    const publishing = Promise.withResolvers<void>();
    const continueSaving = Promise.withResolvers<void>();
    const save = proposalStore.save.bind(proposalStore);
    const publication = mock.method(proposalStore, 'save', async (value: Parameters<typeof save>[0]) => {
      publishing.resolve();
      await continueSaving.promise;
      return save(value);
    });
    const nextStarted = Promise.withResolvers<void>();
    const drainBacklog = Promise.withResolvers<void>();
    const pendingMedia = mock.method(store, 'getMedia');
    try {
      const job = await jobStore.create('regenerate-range', race.id, { startMs: 0, endMs: 3000 });
      await publishing.promise;
      pendingMedia.mock.mockImplementation(async () => {
        nextStarted.resolve();
        await drainBacklog.promise;
        return null; // Following jobs never touch audio or the mocked provider.
      });
      for (let i = 0; i < 81; i++) {
        await jobStore.create('regenerate-range', race.id, { startMs: i + 1, endMs: 3000 });
      }
      await jobStore.cancel(job.id); // Too late: publication already started.
      continueSaving.resolve();
      await nextStarted.promise;
      const completed = await jobStore.get(job.id);
      assert.equal(completed?.status, 'completed', 'the paid result must be visible even with more than 80 active jobs');
      assert.ok(completed.proposalId && await proposalStore.get(completed.proposalId));
      const disk = JSON.parse(await fs.readFile(config.jobsFile, 'utf8'));
      assert.ok(disk.some((row: { id: string; status: string }) => row.id === job.id && row.status === 'completed'));
    } finally {
      continueSaving.resolve();
      drainBacklog.resolve();
      try { await finished('drain-backlog'); }
      finally {
        pendingMedia.mock.restore();
        publication.mock.restore();
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { jobStore } = await import('../apps/server/src/services/job-store.js');
  await jobStore.start();
  const app = express().use(express.json());
  app.use('/projects', (await import('../apps/server/src/routes/projects.js')).default);
  app.use('/jobs', (await import('../apps/server/src/routes/jobs.js')).default);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  for (const [scenario, name] of [
    ['local-rebuild', 'local rebuild uses saved rows, preserves locks, checkpoints History and makes zero provider calls'],
    ['rebuild-races', 'queued and running rebuilds protect concurrent edits and respect cancellation through publication'],
    ['glossary', 'queued generation, range Apply and resumed legacy jobs retain glossary ownership'],
  ]) test(name, () => {
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', 'tsx', fileURLToPath(import.meta.url), '--pipeline-fixture', scenario],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  });

  test('Deep Verify persists partial evidence, ranks KFA path scores, and cancelled proposals never publish', () => {
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', 'tsx', fileURLToPath(import.meta.url), '--pipeline-fixture'],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  });

  test('unlocked captions leave the generated list untouched', () => {
    assert.equal(preserveCaptionLocks(original, proposed), proposed);
  });

  test('a cue inside nested locks preserves both reviewed captions and leaves touching cues separate', () => {
    const outer = { ...cue('outer', 'protected', 0, 2000), textLocked: true };
    const early = { ...cue('early', 'earlier', 100, 300), textLocked: true };
    const inner = { ...cue('inner', 'reviewed', 1500, 1700), timingLocked: true };
    const adjacent = cue('adjacent', 'after', 2000, 2500);
    const result = preserveCaptionLocks([inner, early, outer], [adjacent, cue('both', 'new', 1500, 1700)]);
    assert.deepEqual(result.map(({ id, text, startMs, endMs }) => [id, text, startMs, endMs]), [
      ['outer', 'protected', 0, 2000], ['early', 'earlier', 100, 300],
      ['inner', 'reviewed', 1500, 1700], ['adjacent', 'after', 2000, 2500],
    ]);
  });

  test('partial overlaps qualify at exactly 40 ms or 12% of the shorter cue, whichever is larger', () => {
    for (const [duration, threshold] of [[200, 40], [1000, 120]]) {
      const lock = { ...cue('lock', 'saved', 1000, 1000 + duration), timingLocked: true };
      const below = cue('below', 'before', 0, lock.startMs + threshold - 1);
      const exact = cue('exact', 'replacement', lock.endMs - threshold, 3000);
      assert.deepEqual(preserveCaptionLocks([lock], [below, exact]).map(c => [c.id, c.text]),
        [['below', 'before'], ['lock', 'replacement']]);
    }
  });

  test('1 ms edge overlaps preserve adjacent sentences while contained tiny cues belong to the lock', () => {
    const lock = { ...cue('lock', 'saved', 100, 500), textLocked: true, timingLocked: true };
    const left = cue('left', 'before', 0, 101), right = cue('right', 'after', 499, 1000);
    assert.deepEqual(preserveCaptionLocks([lock], [left, cue('short', 'inside', 140, 147), right]).map(c => c.id),
      ['left', 'lock', 'right']);
  });

  test('commit observes late locks and unlocks; cancellation at publication leaves the saved captions intact', async () => {
    const initial = await seed('commit');
    const current = await store.upsert({ ...initial, captions: [{ ...original[0], text: 'protected', textLocked: true }, ...original.slice(1)] });
    const generated = { ...initial, captions: proposed, transcript: transcript(words(proposed)), transcriptNeedsSync: false };
    await assert.rejects(pipeline.commitTranscriptionResult(generated, initial.media, undefined,
      { checkCancelled() {}, beforeCommit() { throw new Error('cancelled'); } }), /cancelled/);
    assert.deepEqual((await store.get(current.id))?.captions, current.captions);
    const saved = await pipeline.commitTranscriptionResult(generated, initial.media, undefined);
    assert.deepEqual(saved.captions.map(c => c.text), ['protected', 'second', 'third']);
    assert.equal(saved.transcriptNeedsSync, true);
    await store.upsert({ ...saved, captions: saved.captions.map(c => ({ ...c, textLocked: false })) });
    assert.deepEqual((await pipeline.commitTranscriptionResult(generated, initial.media, undefined)).captions, proposed);
  });

  for (const mode of ['all', 'text-only'] as const) {
    test(mode + ' applies shortened wording around a lock exactly once and drops emptied trailing slots', async () => {
      const lock = { ...original[1], text: 'locked', textLocked: true };
      const project = await seed(mode, [original[0], lock, original[2]]);
      const id = await proposal(project, [proposed[0], lock, proposed[2]]);
      const saved = await pipeline.applyRegenerationProposal(project.id, id, mode, 'new locked');
      assert.deepEqual(saved.captions.map(c => c.text), ['new', 'locked']);
      assert.deepEqual(saved.captions[1], lock);
    });
  }

  test('short edits reserve a timing-locked slot and preserve opening punctuation', async () => {
    const lock = { ...original[1], timingLocked: true };
    const project = await seed('timing-lock', [original[0], lock, original[2]]);
    const id = await proposal(project, [proposed[0], lock, proposed[2]]);
    const saved = await pipeline.applyRegenerationProposal(project.id, id, 'text-only', '“New!”');
    assert.deepEqual(saved.captions.map(c => [c.id, c.startMs, c.endMs, c.text]), [[lock.id, lock.startMs, lock.endMs, '“New!”']]);
  });

  test('timing-only cannot import words or word timing from extra proposed slots', async () => {
    const project = await seed('timing', [cue('current', 'kept', 0, 3000)]);
    const id = await proposal(project);
    const saved = await pipeline.applyRegenerationProposal(project.id, id, 'timing-only');
    assert.deepEqual(saved.captions.map(c => [c.id, c.text, c.startMs, c.endMs]), [['current', 'kept', 0, 900]]);
    assert.equal(saved.transcriptNeedsSync, true);
  });

  test('interior range replacement keeps both exterior words visible and rejects uncertain manual splits', async () => {
    const tokens = words(original);
    const project = await seed('partial', [cue('whole', 'one two three', 0, 3000)], tokens);
    const id = await proposal(project, [proposed[1]], 1000, 1900, [tokens[0], words(proposed)[1], tokens[2]]);
    const saved = await pipeline.applyRegenerationProposal(project.id, id, 'all');
    assert.deepEqual(saved.captions.map(c => c.text), ['one', 'second', 'three']);
    assert.equal(saved.transcriptNeedsSync, false);
    const manual = await seed('manual-edge', [cue('whole', 'edited wording', 0, 3000)], tokens);
    const stale = await proposal(manual, [proposed[1]], 1000, 1900);
    await assert.rejects(pipeline.applyRegenerationProposal(manual.id, stale, 'all'), /entire boundary caption/);
    assert.deepEqual((await store.get(manual.id))?.captions, manual.captions);
  });

  test('indented proposals reopen and save compactly without losing preview or apply data', async () => {
    const project = await seed('proposal-format');
    const slots = [cue('khmer', 'សួស្តី  ខ្មែរ\nសាកល្បង', 0, 3000)];
    const stored = { ...proposalFixture(project, slots), context: { description: '', vocabulary: ['ខ្មែរ'] } };
    const { id } = stored.summary;
    const file = path.join(config.proposalDir, id + '.json');
    const indented = JSON.stringify(stored, null, 2);
    await fs.mkdir(config.proposalDir, { recursive: true });
    await fs.writeFile(file, indented);
    const reopened = await proposalStore.get(id);
    assert.ok(reopened);
    await proposalStore.save(reopened);
    const saved = await fs.readFile(file, 'utf8');
    assert.deepEqual(JSON.parse(saved), stored);
    assert.ok(Buffer.byteLength(saved) < Buffer.byteLength(indented));

    const url = base + '/projects/' + project.id + '/regeneration-proposals/' + id;
    const preview = await fetch(url);
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), stored.summary);
    const applied = await fetch(url + '/apply', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'all' }),
    });
    assert.equal(applied.status, 200);
    assert.deepEqual((await applied.json()).captions, slots);
  });

  test('appearance-only saves preserve proposal GET and apply; caption and media changes invalidate them', async () => {
    const project = await seed('style');
    const id = await proposal(project);
    const url = base + '/projects/' + project.id + '/regeneration-proposals/' + id;
    await store.setCaptionAppearance(project.id, { ...DEFAULT_CAPTION_APPEARANCE, fontSize1080: 70 });
    assert.equal((await fetch(url)).status, 200);
    const applied = await pipeline.applyRegenerationProposal(project.id, id, 'all');
    assert.equal(applied.captionAppearance?.fontSize1080, 70);
    const nextId = await proposal(applied);
    await store.upsert({ ...applied, captions: original });
    assert.equal((await fetch(url)).status, 404);
    await assert.rejects(pipeline.applyRegenerationProposal(project.id, nextId, 'all'), /project changed/i);
    const stored = (await proposalStore.get(nextId))!;
    assert.equal(pipeline.proposalMatchesProject(stored, { ...applied, media: { ...applied.media, filename: 'other.wav' } }), false);
    assert.equal(pipeline.proposalMatchesProject(stored, { ...applied, transcript: null }), false);
  });

  test('legacy SRT response bytes match the serialized receipt basis', async () => {
    const project = await seed('srt', [original[2], original[0]]);
    const response = await fetch(base + '/projects/srt/export.srt');
    assert.equal(response.status, 200);
    const content = JSON.parse(exportContentBasis(project, 'srt')).content;
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(content, 'utf8'));
    const { exportFingerprint, readExportEvidence } = await import('../apps/server/src/services/export-evidence.js');
    assert.equal((await readExportEvidence(project.id))[0]?.fingerprint, exportFingerprint(project, 'srt'));
  });

  test('project vocabulary beats request-echoed defaults and same-canonical aliases share a term slot', async (t) => {
    const defaults = Array.from({ length: 100 }, (_, i) => 'default' + i);
    defaults.push('Widget | profile alias');
    const profile = await profileStore.get();
    t.mock.method(profileStore, 'get', async () => ({ ...profile, defaultVocabulary: defaults }));
    const ctx = await pipeline.resolveRequestedContext(await seed('terms'), { vocabulary: [...defaults, 'Widget | project alias', 'Specific'] });
    assert.deepEqual(ctx.vocabulary.slice(0, 2), ['Widget | project alias | profile alias', 'Specific']);
    assert.equal(ctx.vocabulary.length, 100);
  });

  test('wording redistribution keeps interior opening symbols and preserves repeated lock occurrences', () => {
    const two = [cue('a', 'old', 0, 1000), cue('b', '$25', 1000, 2000)];
    const locked = [two[0], { ...two[1], textLocked: true }];
    const texts = (result: CaptionSegment[]) => result.map((item) => item.text);
    assert.deepEqual(texts(distributeCaptionWording('Pay $25', two)), ['Pay', '$25']);
    assert.deepEqual(texts(distributeCaptionWording('Pay $25', locked)), ['Pay', '$25']);
    assert.deepEqual(texts(distributeCaptionWording('Say “yes”', two)), ['Say', '“yes”']);
    const repeated = [{ ...original[0], text: 'alpha OK beta' },
      { ...original[1], text: 'OK', textLocked: true }, { ...original[2], text: 'gamma' }];
    assert.deepEqual(texts(distributeCaptionWording('alpha OK beta OK gamma', repeated)), texts(repeated));
    assert.throws(() => distributeCaptionWording('alpha OK revised OK gamma', repeated), /ambiguous/i);
  });

  test('rebuilt diagnostics identify the actual local aligner after regenerating a legacy range', () => {
    const legacy = { ...diagnostics, engine: 'google-cloud-stt-v2' as const, provider: 'google-cloud' as const, location: 'legacy' };
    const rebuilt = rebuildDiagnostics(words(original), legacy, 3000, diagnostics);
    assert.deepEqual([rebuilt.engine, rebuilt.provider, rebuilt.location], ['kfa-local', 'local', undefined]);
  });

  test('stage writes expose complete JSON, clean failed temporary files, and preserve the last good cache', async (t) => {
    await writeStageCache('cache', 'timing', 'old', 'first');
    const rename = t.mock.method(fs, 'rename', async () => { throw new Error('disk unavailable'); });
    assert.equal(await writeStageCache('cache', 'timing', 'new', 'second'), null);
    assert.equal(rename.mock.callCount(), 1);
    assert.equal((await readStageCache('cache', 'timing', 'old'))?.value, 'first');
    assert.deepEqual(await fs.readdir(projectCacheDir('cache')), ['timing-stage.json']);
  });

  const uploaded = { uri: 'local-fixture', mimeType: 'audio/wav' };
  const models = { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' };
  const fakeAI = (create: () => Promise<unknown>) => ({ interactions: { create } }) as unknown as GoogleGenAI;
  const output = (text: string) => ({ status: 'completed', output_text: JSON.stringify({ fullText: text }) });
  test('incomplete structured and transcription-only interactions reject even parseable output', async () => {
    let calls = 0;
    const ai = fakeAI(async () => { calls++; return { ...output('ខ្មែរ'), status: 'incomplete' }; });
    await assert.rejects(gemini.runGeminiModelChain(ai, uploaded, '', [], undefined, models), /incomplete/);
    assert.equal(calls, 1);
    await assert.rejects(gemini.makeTranscriptionRescueInteraction(ai, models.model, uploaded, []), /incomplete/);
  });
  test('a short range can contain only a Latin brand; whole clips, longer ranges and Thai contamination remain guarded', async () => {
    const ai = fakeAI(async () => output('iPhone 16 Pro'));
    const range = { variant: 'alternative' as const, rangeDurationMs: 2500 };
    assert.equal((await gemini.runGeminiModelChain(ai, uploaded, '', [], range, models)).fullText, 'iPhone 16 Pro');
    for (const guidance of [undefined, { ...range, rangeDurationMs: 60000 }])
      await assert.rejects(gemini.runGeminiModelChain(ai, uploaded, '', [], guidance, models), /English-only/);
    await assert.rejects(gemini.runGeminiModelChain(fakeAI(async () => output('ไทย')), uploaded, '', [], range, models), /Thai\/Lao/);
  });
  test('model failover counts every attempted interaction and checks cancellation before issuing another', async () => {
    let calls = 0;
    const ai = fakeAI(async () => {
      if (++calls === 1) throw Object.assign(new Error('capacity'), { status: 429 });
      return output('ខ្មែរ');
    });
    assert.equal((await gemini.runGeminiModelChain(ai, uploaded, '', [], undefined, models)).attempts, 2);
    calls = 0;
    const check = () => { if (calls) throw new Error('cancelled'); };
    await assert.rejects(gemini.runGeminiModelChain(ai, uploaded, '', [], undefined, models, [], check), /cancelled/);
    assert.equal(calls, 1);
  });
  test('same-model retries recheck cancellation and count toward eventual failover', async (t) => {
    const previous = [config.geminiRetryMaxMs, config.geminiMaxRetries];
    t.after(() => { [config.geminiRetryMaxMs, config.geminiMaxRetries] = previous; });
    config.geminiRetryMaxMs = 0;
    config.geminiMaxRetries = 1;
    let calls = 0;
    const ai = fakeAI(async () => {
      if (++calls <= 2) throw Object.assign(new Error('capacity'), { status: 503 });
      return output('ខ្មែរ');
    });
    assert.equal((await gemini.runGeminiModelChain(ai, uploaded, '', [], undefined, models)).attempts, 3);
    calls = 0;
    await assert.rejects(gemini.runGeminiModelChain(ai, uploaded, '', [], undefined, models, [],
      () => { if (calls) throw new Error('cancelled'); }), /cancelled/);
    assert.equal(calls, 1);
  });

  test('same-job candidate signatures distinguish credentials and expected language', async (t) => {
    const audio = path.join(root, 'signature.wav');
    await fs.writeFile(audio, 'fixture');
    const signature = (key: string) => gemini.geminiCheckpointSignature(audio, undefined, undefined, { ...models, apiKey: key });
    const initial = await signature('fixture-one');
    assert.notEqual(initial, await signature('fixture-two'));
    const language = config.localWhisperLanguage;
    t.after(() => { config.localWhisperLanguage = language; });
    config.localWhisperLanguage = 'en';
    assert.notEqual(initial, await signature('fixture-one'));
  });

  test('distinct operations queue FIFO, duplicate HTTP admissions identify their handle, and active jobs survive the history cap', async (t) => {
    const project = await seed('queue');
    const blocker = await seed('blocker');
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const originalGetMedia = store.getMedia.bind(store);
    const check = t.mock.method(store, 'getMedia', async (id: string) => {
      if (id === blocker.id) { entered.resolve(); await release.promise; return null; }
      return originalGetMedia(id);
    });
    const order: string[] = [];
    const unsubscribe = jobStore.subscribe(snapshot => {
      for (const job of snapshot) if (job.projectId === project.id && job.status === 'running' && !order.includes(job.id)) order.push(job.id);
    });
    try {
      await jobStore.create('transcribe', blocker.id, {});
      await entered.promise;
      const post = async (payload: object) => {
        const response = await fetch(base + '/jobs/regenerate-range', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, projectId: project.id, expectedMedia: project.media }) });
        return { status: response.status, job: await response.json() };
      };
      const range = { startMs: 0, endMs: 500 };
      const first = await post(range);
      assert.equal(first.status, 202); assert.equal(first.job.created, true);
      const again = await post(range);
      assert.equal(again.status, 202); assert.equal(again.job.created, false); assert.equal(again.job.id, first.job.id);
      const changedModel = await post({ ...range, generationModel: 'gemini-helium' });
      assert.notEqual(changedModel.job.id, first.job.id);
      const ids = [first.job.id, changedModel.job.id];
      for (const [proposalId, strategy] of [['parent1', 'deep-verify'], ['parent2', 'deep-verify'], ['parent1', 'alternative']] as const) {
        const admitted = await jobStore.createWithDisposition('refine-proposal', project.id, { proposalId, strategy });
        assert.equal(admitted.created, true); ids.push(admitted.job.id);
      }
      for (let i = 1; i <= 77; ++i) {
        const result = await jobStore.createWithDisposition('regenerate-range', project.id, { startMs: i, endMs: 500 });
        assert.equal(result.created, true); ids.push(result.job.id);
      }
      const disk = JSON.parse(await fs.readFile(config.jobsFile, 'utf8'));
      assert.equal(disk.length, ids.length + 1); assert.ok(disk.every((row: { status: string }) => ['running', 'queued'].includes(row.status)));
      check.mock.mockImplementation(async () => null); // Drain each worker before it touches audio.
      release.resolve();
      await t.waitFor(() => assert.equal(jobStore.hasAnyActive(), false), { timeout: 30000, interval: 10 });
      assert.deepEqual(order, ids);
      assert.equal((await jobStore.list()).length, 80);
    } finally {
      release.resolve();
      unsubscribe();
    }
  });
}
