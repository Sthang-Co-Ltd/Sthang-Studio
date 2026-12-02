import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import express from 'express';
import { DEFAULT_CAPTION_APPEARANCE, exportContentBasis, type CaptionProject, type CaptionSegment, type TimedToken } from '@kcs/shared';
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
let listens = 0;
if (child) {
  const moduleURL = (name: string) => new URL('../apps/server/src/services/' + name + '.ts', import.meta.url).href;
  mock.module(moduleURL('gemini'), { namedExports: { ...gemini, transcribeTextWithGemini: async (_: string, _context: unknown, guidance?: { variant: string }) => {
    listens++;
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
  mock.module(moduleURL('local-timing'), { namedExports: { ...local, alignTimingLocally: async (_: string, _dir: string, text: string) => ({
    ...diagnostics, transcript: text, words: [{ text, startMs: 0, endMs: 2500, confidence: text === 'strong' ? 0.99 : 0.01 }],
  }) } });
  const settings = await import('../apps/server/src/services/generation-settings.js');
  mock.module(moduleURL('generation-settings'), { namedExports: { ...settings,
    resolveGenerationSettings: async () => ({ model: 'fixture', fallbackModel: '', configured: true }) } });
}
const pipeline = await import('../apps/server/src/services/project-processing.js');
async function proposal(project: CaptionProject, slots = proposed, startMs = 0, endMs = 3000, tokens = words(slots)) {
  const id = project.id + '-proposal';
  const value = { summary: { id, projectId: project.id, projectTitle: project.title, createdAt: project.updatedAt,
    expiresAt: new Date(Date.now() + 3600000).toISOString(), startMs, endMs, lockedCaptionsPreserved: 0, unchangedCount: 0,
    changes: [], currentCaptions: project.captions, proposedCaptions: slots, passNumber: 1, strategy: 'standard' as const },
    sourceUpdatedAt: project.updatedAt, sourceStateKey: pipeline.proposalStateKey(project), originalCaptions: project.captions,
    proposedCaptions: slots, proposedTokens: tokens, proposedTranscript: transcript(tokens), proposedTiming: diagnostics,
    context: project.transcriptionContext };
  await proposalStore.save(value);
  return id;
}

if (child) {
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
    const legacy = await seed('legacy-range');
    legacy.transcript!.timing = { ...diagnostics, engine: 'google-cloud-stt-v2', provider: 'google-cloud' };
    await store.upsert(legacy);
    const range = await pipeline.createRangeRegenerationProposal(legacy.id, 0, 1000);
    assert.equal((await proposalStore.get(range.id))!.proposedTranscript?.timing?.engine, 'google-cloud-stt-v2');
    const full = await pipeline.createRangeRegenerationProposal(legacy.id, 0, 3000);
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

  test('Deep Verify persists partial evidence, ranks KFA path scores, and cancelled proposals never publish', () => {
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', 'tsx', fileURLToPath(import.meta.url), '--pipeline-fixture'],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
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
      const changedModel = await post({ ...range, generationModel: 'gemini-4-hydrogen' });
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
