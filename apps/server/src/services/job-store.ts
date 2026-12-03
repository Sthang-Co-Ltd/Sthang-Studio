import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { nanoid } from 'nanoid';
import { isExportJobType } from '@kcs/shared';
import type {
  CaptionAppearance,
  CaptionGenerationModel,
  CaptionSegment,
  ProcessingJob,
  ProcessingJobType,
  RegenerationRefinementInput,
  TranscriptionContext,
  VideoExportSettings,
} from '@kcs/shared';
import { config } from '../config.js';
import { jobAdmission, JobAdmissionError } from './job-admission.js';
import { store } from './store.js';
import { analyticsBuckets, captureAnalytics } from './analytics.js';
import { createRangeRegenerationProposal, hasLegacyTranscript, rebuildProjectTiming, refineRegenerationProposal,
  StaleProjectRevisionError, transcribeProject, type ContextAdmission } from './project-processing.js';
import { withProcessingRun } from './run-context.js';
import { removeRunCheckpoints } from './run-checkpoints.js';
import { renderCaptionedVideo } from './video-export.js';
import { cleanupStaleVideoExportWork } from './export-maintenance.js';
import { atomicJobWrite, createJobPersistence } from './job-persistence.js';
import { isCaptionGenerationModel, resolveGenerationSettings, type GenerationModelPair } from './generation-settings.js';
import { exportFingerprint, recordExportEvidence } from './export-evidence.js';
import { isCaptionLayerPublication, verifyCaptionLayerPublication, verifyExportPublication,
  type CaptionLayerPublication, type ExportPublication } from './export-publication.js';
import type { CaptionLayerRenderer } from './caption-layer-types.js';

interface JobPayload {
  generationModel?: CaptionGenerationModel;
  geminiModels?: GenerationModelPair;
  sourceMediaFilename?: string;
  sourceMediaSize?: number;
  transcriptionContext?: TranscriptionContext;
  contextAdmission?: ContextAdmission;
  rebuildTimingRevision?: string;
  force?: boolean;
  startMs?: number;
  endMs?: number;
  proposalId?: string;
  strategy?: RegenerationRefinementInput['strategy'];
  accuracyHint?: string;
  editedText?: string;
  useProposalAsBaseline?: boolean;
  exportSettings?: VideoExportSettings;
  exportAppearance?: CaptionAppearance;
  exportCaptions?: CaptionSegment[];
  exportMediaFilename?: string;
  exportMediaSize?: number;
  /** Durable pre-publication identity; never inferred from an export filename. */
  exportPublication?: ExportPublication;
  captionLayerPublication?: CaptionLayerPublication;
}

interface JobPerformance {
  runStartedAt: string;
  totalMs: number;
  stageMs: Record<string, number>;
}

interface StoredJob extends ProcessingJob {
  payload: JobPayload;
  cancelRequested?: boolean;
  /** Internal diagnostics returned in job JSON but intentionally not required by the UI contract. */
  performance?: JobPerformance;
}

interface RuntimePerformanceState {
  runStartedAt: string;
  startedMs: number;
  lastMs: number;
  lastStage: string;
  stageMs: Record<string, number>;
}

type JobSubscriber = (snapshot: ProcessingJob[]) => void;
type JobLane = 'caption' | 'export';

let jobs: StoredJob[] = [];
let publishedJobs: StoredJob[] = [];
let historyUnavailable = true;
let historyRetry: Promise<void> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();
const pumping: Record<JobLane, boolean> = { caption: false, export: false };
// After this synchronous boundary cancellation can no longer undo publication.
const committingCaptionJobs = new Set<string>();
const performanceStates = new Map<string, RuntimePerformanceState>();
const subscribers = new Set<JobSubscriber>();
let captionLayerRendererForTest: CaptionLayerRenderer | undefined;

export function setCaptionLayerRendererForTest(renderer?: CaptionLayerRenderer) {
  captionLayerRendererForTest = renderer;
}

const persistence = createJobPersistence(
  () => jobs,
  (contents) => atomicJobWrite(config.jobsFile, contents),
  () => console.warn('[jobs] Progress snapshot could not be saved; the next update will retry.'),
);

export class JobHistoryUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Saved Activity could not be read safely. Existing history was kept. Retry Activity after checking local storage.', options);
    this.name = 'JobHistoryUnavailableError';
  }
}

export class JobPersistenceError extends Error {
  constructor(options?: ErrorOptions) {
    super('Studio could not save the processing request. Existing saved work was kept. Check local storage and try again.', options);
    this.name = 'JobPersistenceError';
  }
}

function assertHistoryAvailable() {
  if (historyUnavailable) throw new JobHistoryUnavailableError();
}

/** Serialize snapshot capture so progress cannot persist a failed admission.
 * Create/resume/start publish only after commit; ordinary processing patches
 * retain their existing immediate read visibility and sampled progress writes. */
function serializeMutation<T>(operation: () => Promise<T>, requireHistory = true, rollbackOnFailure = true): Promise<T> {
  const task = mutationQueue.then(async () => {
    if (requireHistory) assertHistoryAvailable();
    const previous = jobs;
    try {
      const result = await operation();
      if (publishedJobs !== jobs) {
        publishedJobs = jobs;
        notifySubscribers();
      }
      return result;
    } catch (error) {
      if (rollbackOnFailure) jobs = previous;
      throw error;
    }
  });
  mutationQueue = task.then(() => undefined, () => undefined);
  return task;
}

function active(job: StoredJob) {
  return job.status === 'queued' || job.status === 'running';
}

const terminalHistoryLimit = 80;

function protectedHistoryRow(job: StoredJob) {
  return active(job) || job.stage === 'checking-export-completion';
}

function pruneHistory(rows: StoredJob[], justUpdated?: StoredJob) {
  if (rows.length <= terminalHistoryLimit) return rows;
  const terminal = rows.filter((job) => !protectedHistoryRow(job));
  if (terminal.length <= terminalHistoryLimit) return rows;
  // Keep terminal results independently of queued/running work. Rank by last
  // update, with the just-published row winning even when clocks tie.
  terminal.sort((a, b) => a === b ? 0 : a === justUpdated ? -1 : b === justUpdated ? 1
    : b.updatedAt.localeCompare(a.updatedAt));
  const keep = new Set(terminal.slice(0, terminalHistoryLimit));
  // Preserve the original admission order used by the FIFO lane.
  return rows.filter((job) => protectedHistoryRow(job) || keep.has(job));
}

function sameOperation(type: ProcessingJobType, left: JobPayload, right: JobPayload) {
  const basis = (payload: JobPayload) => [
    payload.sourceMediaFilename, payload.sourceMediaSize, payload.generationModel ?? 'automatic', payload.geminiModels,
    payload.force ?? false, payload.transcriptionContext, payload.rebuildTimingRevision, payload.startMs, payload.endMs,
    payload.proposalId, payload.strategy, payload.accuracyHint, payload.editedText, payload.useProposalAsBaseline ?? false,
    ...(isExportJobType(type) ? [payload.exportSettings, payload.exportAppearance, payload.exportCaptions,
      payload.exportMediaFilename, payload.exportMediaSize] : []),
  ];
  return isDeepStrictEqual(basis(left), basis(right));
}

function laneFor(type: ProcessingJobType): JobLane {
  return isExportJobType(type) ? 'export' : 'caption';
}

function savedExportPublication(job: StoredJob) {
  if (job.type === 'export-caption-layer') return job.payload.captionLayerPublication;
  if (job.type === 'export-video') return job.payload.exportPublication;
}

function beginPerformance(id: string) {
  const now = Date.now();
  const state: RuntimePerformanceState = {
    runStartedAt: new Date(now).toISOString(),
    startedMs: now,
    lastMs: now,
    lastStage: 'starting',
    stageMs: {},
  };
  performanceStates.set(id, state);
  return performanceSnapshot(state, now);
}

function performanceSnapshot(state: RuntimePerformanceState, now = Date.now()): JobPerformance {
  return {
    runStartedAt: state.runStartedAt,
    totalMs: Math.max(0, now - state.startedMs),
    stageMs: { ...state.stageMs },
  };
}

function advancePerformance(id: string, nextStage: string) {
  const state = performanceStates.get(id);
  if (!state) return undefined;
  const now = Date.now();
  const elapsed = Math.max(0, now - state.lastMs);
  state.stageMs[state.lastStage] = (state.stageMs[state.lastStage] || 0) + elapsed;
  state.lastMs = now;
  state.lastStage = nextStage;
  return performanceSnapshot(state, now);
}

function finishPerformance(id: string, terminalStage: string) {
  const snapshot = advancePerformance(id, terminalStage);
  const state = performanceStates.get(id);
  if (!state) return snapshot;
  const final = performanceSnapshot(state);
  performanceStates.delete(id);
  return final;
}

function isStoredJob(value: unknown): value is StoredJob {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const job = value as StoredJob;
  return ['id', 'projectId', 'projectTitle', 'stage', 'message', 'createdAt', 'updatedAt']
    .every((key) => typeof (job as unknown as Record<string, unknown>)[key] === 'string')
    && (isExportJobType(job.type) || ['transcribe', 'regenerate-range', 'refine-proposal'].includes(job.type))
    && ['queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled'].includes(job.status)
    && Number.isFinite(job.progress) && typeof job.canResume === 'boolean'
    && Boolean(job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload));
}

async function load() {
  const publications: StoredJob[] = [];
  try {
    await serializeMutation(async () => {
      let parsed: unknown;
      try { parsed = JSON.parse(await fs.readFile(config.jobsFile, 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        parsed = [];
      }
      if (!Array.isArray(parsed) || !parsed.every(isStoredJob)) throw new Error('Invalid saved Activity structure');
      const now = new Date().toISOString();
      let interrupted = 0;
      jobs = pruneHistory(parsed.map((job) => {
        if (savedExportPublication(job) && !['completed', 'cancelled'].includes(job.status)) {
          interrupted += 1;
          const pending = { ...job, status: 'interrupted' as const, stage: 'checking-export-completion',
            message: job.type === 'export-caption-layer' ? 'Checking whether this caption layer finished before Studio stopped.'
              : 'Checking whether this video finished before Studio stopped. No render is being restarted.',
            updatedAt: now, canResume: false };
          publications.push(pending);
          return pending;
        }
        if (job.status !== 'running') return job;
        interrupted += 1;
        return {
          ...job,
          status: 'interrupted' as const,
          stage: 'interrupted',
          message: job.type === 'export-caption-layer' ? 'Studio stopped during this caption layer export. Resume restarts the render with the saved snapshot.'
            : job.type === 'export-video' ? 'Studio stopped during this video export. Resume restarts the render with the saved caption and export snapshot.'
              : 'The app stopped during this job. Resume uses saved processing checkpoints where possible.',
          updatedAt: now,
          canResume: true,
        };
      }));
      if (interrupted) {
        await persist();
        console.warn(`[jobs] Recovered ${interrupted} interrupted job${interrupted === 1 ? '' : 's'} after restart. Resume from Activity to continue.`);
      }
      historyUnavailable = false;
    }, false);
  } catch (cause) {
    historyUnavailable = true;
    throw new JobHistoryUnavailableError({ cause });
  }
  // Large completed videos are hashed after startup, once per saved intent. The
  // pending rows are already visible and cannot be resumed during this read.
  if (publications.length) setImmediate(() => {
    void reconcileExportPublications(publications).catch(() => console.warn('[jobs] Saved export completion could not be checked.'));
  });
}

async function reconcileExportPublications(pending: StoredJob[]) {
  for (const captured of pending) {
    const publication = savedExportPublication(captured);
    const owner = {
      id: captured.id, projectId: captured.projectId,
      sourceMediaFilename: captured.payload.sourceMediaFilename ?? captured.payload.exportMediaFilename,
      sourceMediaSize: captured.payload.sourceMediaSize ?? captured.payload.exportMediaSize,
    };
    const checked = captured.type === 'export-caption-layer'
      ? { kind: 'caption-layer' as const, ...await verifyCaptionLayerPublication(config.exportDir, publication, owner) }
      : { kind: 'video' as const, ...await verifyExportPublication(config.exportDir, publication, owner) };
    try {
      await serializeMutation(async () => {
        const current = jobs.find((job) => job.id === captured.id);
        if (!current || current.stage !== 'checking-export-completion' || savedExportPublication(current) !== publication) return;
        if (checked.status === 'published') {
          const receipt = checked.publication;
          const result = checked.kind === 'caption-layer'
            ? { resultCaptionLayer: checked.publication.result, message: 'Caption layer export is ready.' }
            : { resultExport: checked.publication.result, message: 'Captioned video export is ready.' };
          await publishCompletedNow(current, {
            ...result,
            exportContentFingerprint: receipt.contentFingerprint,
            message: `${result.message} The same verified file was recovered after Studio restarted.`,
            completedAt: receipt.result.createdAt,
          });
        } else {
          await patchNow(current.id, { status: 'interrupted',
            stage: checked.status === 'missing' ? 'interrupted' : 'export-completion-uncertain',
            canResume: checked.status === 'missing',
            message: checked.status === 'missing'
              ? current.type === 'export-caption-layer' ? 'Studio stopped before this caption layer was published. Resume restarts the render with its saved snapshot.'
                : 'Studio stopped before this video was published. Resume explicitly restarts the render with its saved caption and export snapshot.'
              : current.type === 'export-caption-layer' ? 'Studio could not verify that the caption layer finished. Check the export folder before starting another render.'
                : 'Studio stopped while finishing this video. Its saved completion could not be verified. Check the export folder before starting another render. No render was restarted.',
          }, false, undefined, true);
        }
      }, true, false);
    } catch { notifySubscribers(); }
  }
}

async function ensureHistoryAvailable() {
  if (!startup) throw new JobHistoryUnavailableError();
  await startup;
  if (!historyUnavailable) return;
  if (!historyRetry) {
    const pending = load();
    historyRetry = pending;
    void pending.finally(() => { if (historyRetry === pending) historyRetry = null; }).catch(() => {});
  }
  await historyRetry;
  pump();
}

async function persist() {
  try { await persistence.flush(); }
  catch (cause) { throw new JobPersistenceError({ cause }); }
}

function publicJob(job: StoredJob): ProcessingJob {
  const { payload: _payload, cancelRequested: _cancelRequested, ...value } = job;
  return value;
}

function isVisibleJob(job: StoredJob) { return !store.isHiddenByBin(job.projectId); }

function publicSnapshot(projectId?: string) {
  return publishedJobs
    .filter((job) => isVisibleJob(job) && (!projectId || job.projectId === projectId))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map(publicJob);
}

function notifySubscribers() {
  if (!subscribers.size) return;
  const snapshot = publicSnapshot();
  for (const subscriber of subscribers) {
    try {
      subscriber(snapshot);
    } catch {
      // A disconnected browser must never interfere with job processing.
    }
  }
}

async function patchNow(id: string, value: Partial<StoredJob>, progressOnly = false, expectedStatuses?: StoredJob['status'][], publishBeforePersist = false) {
  const index = jobs.findIndex((job) => job.id === id);
  if (index < 0 || expectedStatuses && !expectedStatuses.includes(jobs[index].status)) return null;
  const updated = { ...jobs[index], ...value, updatedAt: new Date().toISOString() };
  jobs = pruneHistory(jobs.map((job, position) => position === index ? updated : job), updated);
  if (publishBeforePersist) {
    publishedJobs = jobs;
    notifySubscribers();
  }
  if (progressOnly) persistence.progress();
  else await persist();
  return updated;
}

function patch(id: string, value: Partial<StoredJob>, progressOnly = false, expectedStatuses?: StoredJob['status'][]) {
  const admission = Boolean(expectedStatuses);
  return serializeMutation(() => patchNow(id, value, progressOnly, expectedStatuses, !admission), true, admission);
}

/** Record fine-grained stage timing without changing the user-facing job.stage label. */
export function markJobPerformanceStage(id: string, nextStage: string) {
  advancePerformance(id, nextStage);
}

/** Internal progress observer shared by caption and render workers. */
export async function reportJobProgress(id: string, stage: string, progress: number, message: string, advancePerformanceStage = true) {
  return serializeMutation(async () => {
  const job = jobs.find((item) => item.id === id);
  if (!job) return;
  if (job.cancelRequested || job.status === 'cancelled') throw new Error('Job cancelled by user.');
  if (job.status !== 'running') return;
  const state = performanceStates.get(id);
  const performance = advancePerformanceStage
    ? advancePerformance(id, stage)
    : (state ? performanceSnapshot(state) : undefined);
  await patchNow(id, {
    stage,
    progress: Math.max(0, Math.min(100, Math.round(progress))),
    message,
    ...(performance ? { performance } : {}),
  }, stage === job.stage, undefined, true);
  }, true, false);
}

function completedPayload(job: StoredJob): JobPayload {
  return isExportJobType(job.type)
    ? {
      exportSettings: job.payload.exportSettings,
      exportAppearance: job.payload.exportAppearance,
      sourceMediaFilename: job.payload.sourceMediaFilename,
      sourceMediaSize: job.payload.sourceMediaSize,
      exportMediaFilename: job.payload.exportMediaFilename,
      exportMediaSize: job.payload.exportMediaSize,
      exportPublication: job.payload.exportPublication,
      captionLayerPublication: job.payload.captionLayerPublication,
    }
    : job.payload;
}

/** Successful processing must never become failed work because Activity could not save. */
async function publishCompletedNow(job: StoredJob, value: Partial<StoredJob>) {
  const completion: Partial<StoredJob> = {
    ...value,
    payload: completedPayload(job),
    status: 'completed',
    stage: 'complete',
    progress: 100,
    completedAt: value.completedAt || new Date().toISOString(),
    canResume: false,
    error: undefined,
  };
  try { await patchNow(job.id, completion, false, undefined, true); }
  catch (error) {
    if (!(error instanceof JobPersistenceError)) throw error;
    // patchNow has already published the completed result. Preserve that result
    // and explain the durability failure; do not enter execute's failure path.
    const index = jobs.findIndex((item) => item.id === job.id);
    if (index >= 0 && jobs[index].status === 'completed') {
      jobs = jobs.map((item, position) => position === index ? { ...item,
        message: `${value.message || 'Processing completed.'} Activity could not save this completion. Keep the finished result before closing Studio.`,
        canResume: false,
      } : item);
      publishedJobs = jobs;
      notifySubscribers();
    }
  }
}

async function completeJob(job: StoredJob, value: Partial<StoredJob>, captionCount?: number) {
  const performance = finishPerformance(job.id, 'complete');
  await serializeMutation(() => publishCompletedNow(job, { ...value, performance }), true, false);
  if (!isExportJobType(job.type)) {
    void captureAnalytics('generation_completed', {
      job_type: job.type,
      timing_ms_bucket: analyticsBuckets.milliseconds(performance?.totalMs || 0),
      ...(captionCount == null ? {} : { caption_count_bucket: analyticsBuckets.captions(captionCount) }),
    });
  }
}

export class StaleJobMediaError extends Error {
  constructor() { super('This saved job belongs to an older or unverified media version. Start a new operation from the current project.'); }
}

export async function assertJobMediaCurrent(projectId: string, payload: Pick<JobPayload, 'sourceMediaFilename' | 'sourceMediaSize' | 'exportMediaFilename' | 'exportMediaSize'>) {
  const project = await store.getMedia(projectId);
  const filename = payload.sourceMediaFilename ?? payload.exportMediaFilename;
  const size = payload.sourceMediaSize ?? payload.exportMediaSize;
  if (!project || !filename || !Number.isFinite(size) || project.media.filename !== filename || project.media.size !== size) throw new StaleJobMediaError();
}

async function executeJobOperation(job: StoredJob) {
  await assertJobMediaCurrent(job.projectId, job.payload);
  if (job.type === 'export-caption-layer') {
    const project = await store.get(job.projectId);
    if (!project) throw new Error('Project not found');
    const { exportAppearance, exportCaptions, exportMediaFilename, exportMediaSize } = job.payload;
    if (!exportAppearance || !exportCaptions?.some((caption) => caption.text.trim())) {
      throw new Error('This caption layer export does not contain a complete saved render snapshot. Start a new export.');
    }
    if (project.media.filename !== exportMediaFilename || project.media.size !== exportMediaSize) throw new StaleJobMediaError();
    const exportedSnapshot = { ...project, captions: exportCaptions,
      captionAppearance: exportAppearance, transcript: null, transcriptNeedsSync: true };
    const exportContentFingerprint = exportFingerprint(exportedSnapshot, 'caption-layer');
    const renderCaptionLayer = captionLayerRendererForTest ?? (await import('./caption-layer-export.js')).renderCaptionLayer;
    const result = await renderCaptionLayer(project, exportCaptions, exportAppearance, {
      onProgress: (progress, message) => reportJobProgress(job.id, 'caption-layer', progress, message),
      shouldCancel: () => Boolean(publishedJobs.find((item) => item.id === job.id)?.cancelRequested),
      beforePublish: async (result, sha256) => {
        const captionLayerPublication: CaptionLayerPublication = { version: 1, kind: 'caption-layer', jobId: job.id,
          projectId: job.projectId, sourceMediaFilename: exportMediaFilename, sourceMediaSize: exportMediaSize,
          result, sha256, contentFingerprint: exportContentFingerprint };
        if (!isCaptionLayerPublication(captionLayerPublication, { id: job.id, projectId: job.projectId,
          sourceMediaFilename: exportMediaFilename, sourceMediaSize: exportMediaSize })) {
          throw new Error('The caption layer result could not be verified for publication.');
        }
        const saved = await serializeMutation(async () => {
          const current = jobs.find((item) => item.id === job.id);
          if (!current || current.status !== 'running' || current.cancelRequested) throw new Error('Caption layer export cancelled.');
          return patchNow(job.id, { payload: { ...current.payload, captionLayerPublication } }, false, ['running']);
        });
        if (!saved) throw new Error('The verified caption layer could not be reserved for publication.');
        job = saved;
      },
    });
    await recordExportEvidence(exportedSnapshot, 'caption-layer');
    await completeJob(job, {
      message: 'Caption layer export is ready.',
      resultCaptionLayer: result,
      exportContentFingerprint,
    });
    return;
  }
  if (job.type === 'export-video') {
    const project = await store.get(job.projectId);
    if (!project) throw new Error('Project not found');
    if (!job.payload.exportSettings || !job.payload.exportAppearance || !job.payload.exportCaptions) {
      throw new Error('This video export does not contain a complete saved render snapshot. Start a new export.');
    }
    if (project.media.filename !== job.payload.exportMediaFilename || project.media.size !== job.payload.exportMediaSize) {
      throw new Error('The project media changed after this export was created. Start a new export from the current video.');
    }
    const exportedSnapshot = { ...project, captions: job.payload.exportCaptions,
      captionAppearance: job.payload.exportAppearance, transcript: null, transcriptNeedsSync: true };
    const exportContentFingerprint = exportFingerprint(exportedSnapshot, 'video');
    const result = await renderCaptionedVideo(
      project,
      job.payload.exportCaptions,
      job.payload.exportAppearance,
      job.payload.exportSettings,
      {
        onProgress: (progress, message) => reportJobProgress(job.id, 'video-export', progress, message, false),
        onStage: (stage) => markJobPerformanceStage(job.id, stage),
        shouldCancel: () => Boolean(publishedJobs.find((item) => item.id === job.id)?.cancelRequested),
        beforePublish: async (result, sha256) => {
          const publication: ExportPublication = { version: 1, jobId: job.id, projectId: job.projectId,
            sourceMediaFilename: job.payload.sourceMediaFilename ?? job.payload.exportMediaFilename!,
            sourceMediaSize: job.payload.sourceMediaSize ?? job.payload.exportMediaSize!,
            result, sha256, contentFingerprint: exportContentFingerprint };
          const saved = await serializeMutation(async () => {
            const current = jobs.find((item) => item.id === job.id);
            if (!current || current.status !== 'running' || current.cancelRequested) throw new Error('Video export cancelled.');
            return patchNow(job.id, { payload: { ...current.payload, exportPublication: publication } }, false, ['running']);
          });
          if (!saved) throw new Error('The verified video could not be reserved for publication.');
          job = saved;
        },
      },
    );
    const evidenceSaved = await recordExportEvidence(exportedSnapshot, 'video');
    await completeJob(job, {
      message: evidenceSaved ? 'Captioned video export is ready.' : 'Captioned video export is ready. Export history could not be saved; freshness is unknown.',
      resultExport: result,
      exportContentFingerprint,
    });
    void captureAnalytics('export_completed', {
      result: 'captioned-video',
      duration_bucket: analyticsBuckets.durationSeconds(result.durationMs / 1000),
    });
    return;
  }
  const checkCancelled = () => {
    if (publishedJobs.find((item) => item.id === job.id)?.cancelRequested) throw new Error('Job cancelled by user.');
  };
  const progress: Parameters<typeof transcribeProject>[3] = (stage, percent, message) => {
    // completeJob publishes the durable result. A second, cancellable progress
    // write after a successful publication could misreport or lose that result.
    if (stage !== 'complete') return reportJobProgress(job.id, stage, percent, message);
  };
  const control = {
    checkCancelled,
    // Older payloads retain their input for Resume. Without an admission
    // baseline a saved glossary cannot safely be replaced by that input.
    contextAdmission: job.payload.contextAdmission ?? { explicit: false },
    beforeCommit: () => serializeMutation(async () => {
      checkCancelled();
      committingCaptionJobs.add(job.id);
    }),
  };
  if (job.type === 'transcribe') {
    const result = job.payload.rebuildTimingRevision
      ? await rebuildProjectTiming(job.projectId, job.payload.rebuildTimingRevision, progress, control)
      : await transcribeProject(job.projectId, job.payload.transcriptionContext, job.payload.force, progress, control);
    await completeJob(job, {
      message: job.payload.rebuildTimingRevision ? 'Saved captions aligned locally.' : 'Full transcription and local timing completed.',
      resultProjectId: result.id,
    }, result.captions.length);
    return;
  }
  if (job.type === 'regenerate-range') {
    const proposal = await createRangeRegenerationProposal(
      job.projectId,
      Number(job.payload.startMs),
      Number(job.payload.endMs),
      job.payload.transcriptionContext,
      progress,
      control,
    );
    await completeJob(job, {
      message: 'Regeneration preview is ready for live A/B review.',
      proposalId: proposal.id,
    }, proposal.proposedCaptions.length);
    return;
  }
  if (!job.payload.proposalId || !job.payload.strategy) throw new Error('Refinement job is missing its proposal or strategy.');
  const proposal = await refineRegenerationProposal(
    job.projectId,
    job.payload.proposalId,
    {
      strategy: job.payload.strategy,
      accuracyHint: job.payload.accuracyHint,
      editedText: job.payload.editedText,
      useProposalAsBaseline: job.payload.useProposalAsBaseline,
    },
    progress,
    control,
  );
  await completeJob(job, {
    message: proposal.strategy === 'deep-verify' && proposal.candidates?.length === 1 && proposal.selectedCandidateReason
      ? proposal.selectedCandidateReason : `Refinement pass ${proposal.passNumber} is ready for live A/B review.`,
    proposalId: proposal.id,
  }, proposal.proposedCaptions.length);
}

async function execute(job: StoredJob) {
  const exportJob = isExportJobType(job.type);
  const exportLabel = job.type === 'export-caption-layer' ? 'Caption layer export' : 'Video export';
  const performance = beginPerformance(job.id);
  let started: StoredJob | null;
  try { started = await patch(job.id, {
    status: 'running',
    startedAt: new Date().toISOString(),
    stage: 'starting',
    progress: 1,
    message: job.type === 'export-caption-layer' ? 'Preparing caption layer export…'
      : exportJob ? 'Preparing captioned video export…' : 'Starting processing job…',
    error: undefined,
    canResume: false,
    cancelRequested: false,
    performance,
  }, false, ['queued']); }
  catch {
    finishPerformance(job.id, 'interrupted');
    // The queued request is durable, but work never started. Make its explicit
    // Resume path reachable even while storage still rejects this recovery note.
    // A cancellation or a newer transition queued during the failed write wins.
    try {
      await serializeMutation(() => patchNow(job.id, {
        status: 'interrupted', stage: 'interrupted', canResume: true,
        message: 'Studio could not save the start of this job. No processing was started. Check local storage, then choose Resume.',
      }, false, ['queued'], true), true, false);
    } catch { notifySubscribers(); }
    // The failed request is now interrupted (or a newer action owns its state).
    // Continue to another admitted job; a failed start must not lose its wakeup.
    return true;
  }
  // A cancellation may have committed while this worker waited for the lane.
  if (!started) { finishPerformance(job.id, 'cancelled'); return true; }
  job = started;
  try {
    // Older jobs predate per-project selection. Snapshot Automatic once on their
    // first execution/resume, then retain it just like newly admitted jobs.
    if (!exportJob && !job.payload.rebuildTimingRevision && !job.payload.geminiModels) {
      const { model, fallbackModel } = await resolveGenerationSettings('automatic');
      job = { ...job, payload: { ...job.payload, geminiModels: { model, fallbackModel } } };
      await patch(job.id, { payload: job.payload });
    }
    if (exportJob) await executeJobOperation(job);
    else await withProcessingRun({ projectId: job.projectId, runKey: job.id, geminiModels: job.payload.geminiModels }, () => executeJobOperation(job));
    if (!exportJob) await removeRunCheckpoints(job.projectId, job.id).catch(() => {});
  } catch (error) {
    const cancelled = publishedJobs.find((item) => item.id === job.id)?.cancelRequested;
    const terminalStage = cancelled ? 'cancelled' : 'failed';
    const finalPerformance = finishPerformance(job.id, terminalStage);
    await patch(job.id, {
      status: cancelled ? 'cancelled' : 'failed',
      stage: terminalStage,
      message: cancelled
        ? exportJob ? `${exportLabel} cancelled. The partial file was removed.` : 'Job cancelled.'
        : exportJob ? `${exportLabel} failed. The source project and captions are unchanged.` : 'Processing failed. Saved checkpoints remain available for retry.',
      error: cancelled ? undefined : error instanceof Error ? error.message : 'Processing failed',
      completedAt: new Date().toISOString(),
      canResume: !cancelled && !(error instanceof StaleJobMediaError || error instanceof StaleProjectRevisionError),
      performance: finalPerformance,
    });
    if (!cancelled && !exportJob) {
      void captureAnalytics('generation_failed', {
        job_type: job.type,
        timing_ms_bucket: analyticsBuckets.milliseconds(finalPerformance?.totalMs || 0),
      });
    }
    if (cancelled && !exportJob) await removeRunCheckpoints(job.projectId, job.id).catch(() => {});
  } finally {
    committingCaptionJobs.delete(job.id);
  }
  return true;
}

async function pumpLane(lane: JobLane) {
  if (pumping[lane]) return;
  pumping[lane] = true;
  try {
    while (true) {
      const next = publishedJobs.slice().reverse().find((job) => job.status === 'queued' && laneFor(job.type) === lane);
      if (!next) break;
      if (!await execute(next)) break;
    }
  } finally {
    pumping[lane] = false;
  }
}

function pump() {
  if (historyUnavailable) return;
  const failed = () => console.warn('[jobs] Processing stopped while saving Activity. Saved checkpoints remain available after restart.');
  void pumpLane('caption').catch(failed);
  void pumpLane('export').catch(failed);
}

/** Reports whether this call reserved a new job in the same in-memory duplicate decision. */
async function createWithDisposition(type: ProcessingJobType, projectId: string, payload: JobPayload): Promise<{ job: ProcessingJob; created: boolean }> {
  return jobAdmission.runForProject(projectId, async () => {
    assertHistoryAvailable();
    const project = await store.get(projectId);
    if (!project) throw new Error('Project not found');
    if (payload.generationModel !== undefined && !isCaptionGenerationModel(payload.generationModel)) throw new Error('Unsupported caption model choice.');
    const rebuildTimingRevision = payload.rebuildTimingRevision
      ?? (type === 'transcribe' && payload.force && hasLegacyTranscript(project) ? project.updatedAt : undefined);
    if (rebuildTimingRevision !== undefined && rebuildTimingRevision !== project.updatedAt) throw new StaleProjectRevisionError();
    const exportJob = isExportJobType(type);
    const settings = exportJob || rebuildTimingRevision ? undefined : await resolveGenerationSettings(payload.generationModel ?? project.generationModel);
    const operation: JobPayload = {
      ...(rebuildTimingRevision ? { rebuildTimingRevision } : payload),
      ...(!rebuildTimingRevision && (type === 'transcribe' || type === 'regenerate-range') ? {
        transcriptionContext: payload.transcriptionContext ?? project.transcriptionContext ?? { description: '', vocabulary: [] },
        contextAdmission: { saved: project.transcriptionContext, explicit: payload.transcriptionContext != null },
      } : {}),
      ...(settings ? {
        generationModel: payload.generationModel ?? project.generationModel ?? 'automatic',
        geminiModels: { model: settings.model, fallbackModel: settings.fallbackModel },
      } : {}),
      sourceMediaFilename: project.media.filename, sourceMediaSize: project.media.size,
    };
    const result = await serializeMutation(async () => {
      const activeJobs = jobs.filter((job) => job.projectId === projectId && active(job)
        && (exportJob ? isExportJobType(job.type) : job.type === type));
      const duplicate = activeJobs.find((job) => job.type === type && !job.cancelRequested && sameOperation(type, job.payload, operation));
      if (duplicate) return { job: publicJob(duplicate), created: false };
      if (exportJob && activeJobs.length) throw new JobAdmissionError(activeJobs.every((job) => job.type === 'export-video') && type === 'export-video'
        ? 'A captioned-video export is already active for this project.' : 'An export is already active for this project.');
      const now = new Date().toISOString();
      const job: StoredJob = {
        id: nanoid(14),
        type,
        projectId,
        projectTitle: project.title,
        status: 'queued',
        stage: 'queued',
        progress: 0,
        message: type === 'export-caption-layer' ? 'Caption layer export is queued.'
          : exportJob ? 'Captioned video export is queued.' : 'Waiting for the local processing worker…',
        createdAt: now,
        updatedAt: now,
        canResume: false,
        payload: operation,
      };
      // Reserve before yielding, so equivalent submissions share one durable job.
      jobs = pruneHistory([job, ...jobs]);
      await persist();
      return { job: publicJob(job), created: true };
    });
    if (result.created && !exportJob) void captureAnalytics('generation_started', { job_type: type });
    // Retrying a durably queued request also restarts a lane whose start-state
    // write previously failed. A running duplicate never starts another worker.
    pump();
    return result;
  });
}

let startup: Promise<void> | undefined;
function start() {
  return startup ??= (async () => {
    await cleanupStaleVideoExportWork();
    await load().catch(() => console.warn('[jobs] Saved Activity is unavailable. Existing history was kept; Retry Activity to check it again.'));
    pump();
  })();
}

export const jobStore = {
  start,
  historyIsAvailable() { return !historyUnavailable; },
  notifyProjectVisibilityChanged: notifySubscribers,

  hasAnyActive() {
    // Terminal status is published in memory before durable persistence and
    // checkpoint cleanup finish. Keep the lane busy through that entire tail.
    return pumping.caption || pumping.export || publishedJobs.some((job) => ['queued', 'running'].includes(job.status));
  },

  hasActiveForProject(projectId: string) {
    return publishedJobs.some((job) => job.projectId === projectId && ['queued', 'running'].includes(job.status));
  },

  hasActiveCaptionJobForProject(projectId: string) {
    return publishedJobs.some((job) => job.projectId === projectId
      && laneFor(job.type) === 'caption'
      && ['queued', 'running'].includes(job.status));
  },

  subscribe(subscriber: JobSubscriber) {
    assertHistoryAvailable();
    subscribers.add(subscriber);
    subscriber(publicSnapshot());
    return () => subscribers.delete(subscriber);
  },

  async removeProject(projectId: string) {
    return serializeMutation(async () => {
      if (this.hasActiveForProject(projectId)) throw new Error('Wait for the active processing job to finish or cancel it before removing this project.');
      jobs = jobs.filter((job) => job.projectId !== projectId);
      await persist();
    });
  },

  async list(projectId?: string) {
    await store.initialize();
    await ensureHistoryAvailable();
    return publicSnapshot(projectId);
  },

  async get(id: string) {
    await store.initialize();
    assertHistoryAvailable();
    const job = publishedJobs.find((item) => item.id === id);
    return job && isVisibleJob(job) ? publicJob(job) : null;
  },

  async create(type: ProcessingJobType, projectId: string, payload: JobPayload) {
    return (await createWithDisposition(type, projectId, payload)).job;
  },

  /** Use when the caller must know whether this request actually created the job. */
  createWithDisposition,

  async resume(id: string) {
    return jobAdmission.run(async () => {
    assertHistoryAvailable();
    const job = publishedJobs.find((item) => item.id === id);
    if (!job) throw new Error('Job not found');
    return jobAdmission.runForProject(job.projectId, async () => {
      await serializeMutation(async () => {
      const job = jobs.find((item) => item.id === id);
      if (!job) throw new Error('Job not found');
      if (!['failed', 'interrupted'].includes(job.status)) throw new Error('Only failed or interrupted jobs can be resumed.');
      const exportJob = isExportJobType(job.type);
      if (savedExportPublication(job) && !job.canResume) {
        throw new Error(job.type === 'export-caption-layer'
          ? 'This caption layer may already have finished. Check its completion in Activity and the export folder before starting another render.'
          : 'This video may already have finished. Check its completion in Activity and the export folder before starting another render.');
      }
      if (jobs.some((other) => other.id !== id && other.projectId === job.projectId && active(other)
        && (exportJob ? isExportJobType(other.type) : other.type === job.type && sameOperation(job.type, other.payload, job.payload)))) {
        throw new Error('Another job of this kind is already active for this project. Finish or cancel it before resuming this saved job.');
      }
      await assertJobMediaCurrent(job.projectId, job.payload);
      if (job.payload.rebuildTimingRevision && (await store.get(job.projectId))?.updatedAt !== job.payload.rebuildTimingRevision) {
        throw new StaleProjectRevisionError();
      }
      if (exportJob && (!job.payload.exportCaptions || !job.payload.exportAppearance
        || job.type === 'export-video' && !job.payload.exportSettings)) {
        throw new Error('This older export job no longer has a complete render snapshot. Start a new export.');
      }
      // Newest admission is stored first, including an explicit requeue.
      jobs = [job, ...jobs.filter((other) => other.id !== id)];
      await patchNow(id, {
        status: 'queued',
        stage: 'queued',
        progress: 0,
        message: job.type === 'export-caption-layer' ? 'Caption layer export queued again with the saved captions and appearance.'
          : exportJob ? 'Export queued again with the saved caption and quality settings.'
            : 'Queued again. Saved stage checkpoints will be reused when valid.',
        error: undefined,
        completedAt: undefined,
        canResume: false,
        cancelRequested: false,
        performance: undefined,
        payload: { ...job.payload, exportPublication: undefined, captionLayerPublication: undefined },
      });
      });
    if (!isExportJobType(job.type)) void captureAnalytics('generation_started', { job_type: job.type });
    pump();
    return (await this.get(id))!;
    });
    });
  },

  async cancel(id: string) {
    await store.initialize();
    const cancelled = await serializeMutation(async () => {
      const job = jobs.find((item) => item.id === id);
      if (!job) throw new Error('Job not found');
      if (!isVisibleJob(job)) return;
      const exportJob = isExportJobType(job.type);
      if (job.status === 'queued') {
        const updated = await patchNow(id, { status: 'cancelled', stage: 'cancelled',
          message: job.type === 'export-caption-layer' ? 'Caption layer export cancelled before it started.'
            : exportJob ? 'Video export cancelled before it started.' : 'Job cancelled before it started.',
          completedAt: new Date().toISOString(), canResume: false }, false, undefined, true);
        if (!exportJob) await removeRunCheckpoints(job.projectId, job.id).catch(() => {});
        return updated;
      }
      if (job.status === 'running' && !committingCaptionJobs.has(id)) {
        return patchNow(id, { cancelRequested: true, message: job.type === 'export-caption-layer'
          ? 'Cancellation requested. Stopping the caption layer render…'
          : exportJob ? 'Cancellation requested. Stopping the local video encoder…' : 'Cancellation requested. The current external stage may finish first.' }, false, undefined, true);
      }
    }, true, false);
    return cancelled ? publicJob(cancelled) : (await this.get(id))!;
  },
};
