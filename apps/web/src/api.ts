import type { WordHighlightCandidateResult } from './word-highlight-apply';
import type {
  AppProfile,
  CaptionAppearance,
  CaptionEdgeRepair,
  CaptionGenerationModel,
  CaptionLayoutCheckInput,
  CaptionLayoutCheckResult,
  CaptionFontImportResult,
  CaptionMode,
  GroupingPassage,
  CaptionProject,
  CaptionProjectAppearance,
  CaptionProjectSummary,
  CaptionSegment,
  CaptionWordTiming,
  WordHighlightFollow,
  ContributionStatus,
  ProcessingJob,
  ProjectHistoryEntry,
  QaProfileSettings,
  RegenerationApplyMode,
  RegenerationProposal,
  RegenerationRefinementInput,
  SystemDoctorReport,
  ProjectStorageStatus,
  TranscriptionContext,
  VideoExportCapabilities,
  VideoExportFontCapability,
  VideoExportSettings,
} from '@kcs/shared';
import type { ProfilePatch } from './profile-state';

export const JOBS_UPDATED_EVENT = 'sthang:jobs-updated';
export type ProjectCreationResponse = CaptionProject & {
  creation?: { attemptId: string; reused: boolean; orderSaved: boolean };
};
let jobSnapshot: ProcessingJob[] | null = null;
let jobEventSource: EventSource | null = null;
let jobStreamOpen = false;
let jobSnapshotRevision = 0;
let jobReadSequence = 0;
let cachedJobRead = 0;
const pendingJobReads = new Map<string | undefined, { revision: number; promise: Promise<ProcessingJob[]> }>();
const JOB_READ_TIMEOUT_MS = 15_000;

function ensureJobEventStream() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined' || jobEventSource) return;
  const source = new EventSource('/api/jobs/events');
  jobEventSource = source;
  source.onopen = () => { jobStreamOpen = true; };
  source.onerror = () => { jobStreamOpen = false; };
  source.addEventListener('jobs', (event) => {
    try {
      const value = JSON.parse((event as MessageEvent<string>).data) as ProcessingJob[];
      if (!Array.isArray(value)) return;
      jobSnapshot = value;
      jobSnapshotRevision++;
      jobStreamOpen = true;
      window.dispatchEvent(new Event(JOBS_UPDATED_EVENT));
    } catch {
      // Keep the polling fallback if a malformed event ever arrives.
    }
  });
}

export type LlmKeySource = 'secure-store' | 'environment' | 'none';

export interface LlmSettingsStatus {
  provider: 'gemini';
  configured: boolean;
  keySource: LlmKeySource;
  maskedKey: string | null;
  model: string;
  fallbackModel: string;
  secureStorageAvailable: boolean;
  secureStorageLabel: string;
  environmentFallbackAvailable: boolean;
  canForgetSecureKey: boolean;
  updatedAt: string | null;
}

export interface LlmConnectionTest {
  ok: boolean;
  level: 'success' | 'warning';
  provider: 'gemini';
  model: string;
  latencyMs: number;
  message: string;
}

export interface SaveLlmSettingsInput {
  apiKey?: string;
  model: string;
  fallbackModel: string;
}

export interface HealthResponse {
  ok: boolean;
  engineVersion: string;
  geminiModel: string;
  geminiFallbackModel: string | null;
  geminiMaxRetries: number;
  geminiNativeVocabularyBias: boolean;
  llm?: LlmSettingsStatus;
  features?: Record<string, boolean>;
  timing: {
    provider: 'local';
    configured: boolean;
    engine: string;
    model: string;
    fallbackEngine: string | null;
    fallbackModel: string | null;
    device: string;
    language: string;
    paidApi: false;
  };
}

export interface UpdateSafetySnapshot {
  dirty: boolean;
  textEditing: boolean;
  reviewMode: boolean;
  proposalOpen: boolean;
  busy: boolean;
  activeJobs: number;
}

export interface UpdateFailureNotice {
  failedAt: string;
  message: string;
}

export type UpdateStatus =
  | { status: 'disabled'; currentVersion: string; message: string; lastFailure?: UpdateFailureNotice }
  | { status: 'up-to-date'; currentVersion: string; lastFailure?: UpdateFailureNotice }
  | { status: 'available'; currentVersion: string; offer: { version: string; publishedAt: string; releaseNotes: string; manifestDigest: string; downloaded: boolean }; lastFailure?: UpdateFailureNotice };

export interface SaveCaptionsResponse {
  project: CaptionProject;
  correctionsCreated: number;
}

export interface CaptionWordTimingCandidate {
  basis: CaptionSegment;
  wordTiming: CaptionWordTiming;
  sourceRevision?: string;
  warnings?: string[];
  edgeRepair?: CaptionEdgeRepair;
}

export type WordHighlightAppliedChange = { id: string; before: CaptionSegment; after: CaptionSegment };
export type WordHighlightReceipt =
  | { committed: false }
  | { committed: true; receiptAvailable: false }
  | { committed: true; intent: 'apply' | 'follow'; applied: WordHighlightAppliedChange[] };

export type ReplacementCleanupWarning = 'history' | 'proposals' | 'old-media' | 'durability';
export type MediaReplacementMode = 'preserve' | 'reset';
export interface MediaReplacementCheckpoint {
  id: string;
  mode: MediaReplacementMode | 'restore';
  createdAt: string;
  previousOriginalName: string;
  retainedBytes?: number;
}
export interface MediaReplacementBasis {
  expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>;
  expectedUpdatedAt: string;
}
export interface PreserveAudioConfirmation {
  token: string;
  expiresAt: string;
}
export type ReplaceMediaResponse = CaptionProject & {
  mediaReplacement: MediaReplacementCheckpoint;
  replacementCleanupWarnings?: ReplacementCleanupWarning[];
};

export interface CorrectionActionResponse {
  profile: AppProfile;
  project: CaptionProject | null;
}

export interface ProjectBinReceipt {
  id: string;
  instanceId: string;
  restoreUntil: string;
}

export interface BinnedProject extends ProjectBinReceipt {
  title: string;
  captionCount: number;
  binnedAt: string;
  purging: boolean;
}

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly retryable?: boolean, readonly title?: string) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export class WordHighlightPublicationError extends ApiRequestError {
  constructor(message: string, code: string, readonly changedIds: string[], readonly expiredKeys: string[]) {
    super(message, 409, code);
    this.name = 'WordHighlightPublicationError';
  }
}

export class MediaAudioMismatchError extends ApiRequestError {
  constructor(message: string, readonly preserveAudioConfirmation: PreserveAudioConfirmation) {
    super(message, 422);
    this.name = 'MediaAudioMismatchError';
  }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, options);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = typeof body?.error === 'string' ? body.error : `Request failed (${res.status})`;
    const confirmation = body?.preserveAudioConfirmation;
    if (res.status === 409 && typeof body?.code === 'string' && body.code.startsWith('WORD_HIGHLIGHT_')) {
      const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
      throw new WordHighlightPublicationError(message, body.code, strings(body.changedIds), strings(body.expiredKeys));
    }
    if (res.status === 422 && body?.code === 'MEDIA_AUDIO_MISMATCH'
      && typeof confirmation?.token === 'string' && confirmation.token.length > 0 && confirmation.token.length <= 4096
      && typeof confirmation?.expiresAt === 'string' && Number.isFinite(Date.parse(confirmation.expiresAt))) {
      throw new MediaAudioMismatchError(message, { token: confirmation.token, expiresAt: confirmation.expiresAt });
    }
    throw new ApiRequestError(message, res.status, typeof body?.code === 'string' ? body.code : undefined,
      typeof body?.retryable === 'boolean' ? body.retryable : undefined,
      body?.code === 'title_conflict' && typeof body.title === 'string' ? body.title : undefined);
  }
  return res.status === 204 ? undefined as T : res.json();
}

async function jobsRequest(projectId?: string) {
  ensureJobEventStream();
  if (jobStreamOpen && jobSnapshot) {
    return projectId ? jobSnapshot.filter((job) => job.projectId === projectId) : jobSnapshot;
  }
  const revision = jobSnapshotRevision;
  const current = pendingJobReads.get(projectId);
  if (current?.revision === revision) return current.promise;
  const read = ++jobReadSequence;
  // Polls, stream reconnects and a manual refresh share one current HTTP read.
  // A job mutation advances the revision, so its follow-up cannot join a read
  // that began before that mutation. Retired reads cannot clear the new owner.
  const controller = new AbortController();
  // Bound this metadata read, including its response body, rather than keeping
  // every coalesced caller attached to a stalled transport indefinitely.
  const timer = setTimeout(() => controller.abort(), JOB_READ_TIMEOUT_MS);
  const pending: { revision: number; promise: Promise<ProcessingJob[]> } = {
    revision,
    promise: request<ProcessingJob[]>(`/api/jobs${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`, { signal: controller.signal }).then((result) => {
      if (revision !== jobSnapshotRevision && jobStreamOpen && jobSnapshot) {
        return projectId ? jobSnapshot.filter((job) => job.projectId === projectId) : jobSnapshot;
      }
      if (!projectId && revision === jobSnapshotRevision && read > cachedJobRead) {
        cachedJobRead = read;
        jobSnapshot = result;
      }
      return result;
    }).catch((error: unknown) => {
      if (revision !== jobSnapshotRevision && jobStreamOpen && jobSnapshot) {
        return projectId ? jobSnapshot.filter((job) => job.projectId === projectId) : jobSnapshot;
      }
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      if (pendingJobReads.get(projectId) === pending) pendingJobReads.delete(projectId);
    }),
  };
  pendingJobReads.set(projectId, pending);
  return pending.promise;
}

async function jobMutation<T>(operation: () => Promise<T>) {
  // Until the server's SSE mutation arrives, force any fallback refresh to ask the
  // server rather than returning a snapshot from immediately before the mutation.
  jobSnapshot = null;
  jobSnapshotRevision++;
  try {
    return await operation();
  } finally {
    // A request can succeed on the server even when its response is lost.
    // Re-read after either outcome; an older in-flight GET cannot seed the cache.
    jobSnapshot = null;
    jobSnapshotRevision++;
  }
}

export const api = {
  health: (signal?: AbortSignal) => request<HealthResponse>('/api/health', { signal }),
  projectStorage: (recheck = false, signal?: AbortSignal) => request<ProjectStorageStatus>(`/api/system/project-storage${recheck ? '?recheck=1' : ''}`, { signal, cache: 'no-store' }),
  updateStatus: () => request<UpdateStatus>('/api/updates'),
  downloadUpdate: (manifestDigest: string, safety: UpdateSafetySnapshot) => request<{ version: string; downloaded: true }>('/api/updates/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ manifestDigest, safety }) }),
  installUpdate: (manifestDigest: string, safety: UpdateSafetySnapshot) => request<{ closing: true; version: string }>('/api/updates/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ manifestDigest, safety }) }),
  doctor: () => request<SystemDoctorReport>('/api/system/doctor'),
  llmSettings: () => request<LlmSettingsStatus>('/api/system/llm-settings'),
  saveLlmSettings: (input: SaveLlmSettingsInput) => request<LlmSettingsStatus>('/api/system/llm-settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  }),
  testLlmConnection: (input: { apiKey?: string; model?: string }) => request<LlmConnectionTest>('/api/system/llm-settings/test', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  }),
  forgetLlmKey: () => request<LlmSettingsStatus>('/api/system/llm-settings/key', { method: 'DELETE' }),
  list: () => request<CaptionProject[]>('/api/projects'),
  listSummaries: (signal?: AbortSignal) => request<CaptionProjectSummary[]>('/api/projects?summary=1', { signal }),
  listProjectBin: (signal?: AbortSignal) => request<{ items: BinnedProject[] }>('/api/project-bin', { signal, cache: 'no-store' }),
  moveProjectToBin: (projectId: string) => request<ProjectBinReceipt>('/api/project-bin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId }),
  }),
  restoreBinnedProject: (id: string, instanceId: string) => request<CaptionProjectSummary>(`/api/project-bin/${encodeURIComponent(id)}/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instanceId }),
  }),
  deleteBinnedProject: (id: string, instanceId: string) => request<void>(`/api/project-bin/${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instanceId }),
  }),
  renameProject: (id: string, title: string, expectedTitle: string) => request<{ id: string; title: string }>(`/api/projects/${encodeURIComponent(id)}/title`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, expectedTitle }),
  }),
  get: (id: string, signal?: AbortSignal) => request<CaptionProject>(`/api/projects/${encodeURIComponent(id)}`, { signal }),
  getAppearance: (id: string, signal?: AbortSignal) => request<CaptionProjectAppearance>(`/api/projects/${encodeURIComponent(id)}/appearance`, { signal, cache: 'no-store' }),
  create: (file: File, title: string, creationAttemptId?: string) => {
    const fd = new FormData();
    fd.append('media', file);
    fd.append('title', title);
    if (creationAttemptId) fd.append('creationAttemptId', creationAttemptId);
    fd.append('lastModified', String(file.lastModified));
    return request<ProjectCreationResponse>('/api/projects', { method: 'POST', body: fd });
  },
  replaceMedia: (id: string, file: File, mode: MediaReplacementMode, basis: MediaReplacementBasis, audioChangeConfirmation?: string) => {
    const fd = new FormData();
    fd.append('media', file);
    fd.append('mode', mode);
    fd.append('expectedMedia', JSON.stringify(basis.expectedMedia));
    fd.append('expectedUpdatedAt', basis.expectedUpdatedAt);
    if (audioChangeConfirmation && mode === 'preserve') fd.append('audioChangeConfirmation', audioChangeConfirmation);
    return request<ReplaceMediaResponse>(`/api/projects/${id}/replace-media`, { method: 'POST', body: fd });
  },
  mediaReplacements: (id: string, signal?: AbortSignal) => request<MediaReplacementCheckpoint[]>(`/api/projects/${encodeURIComponent(id)}/media-replacements`, { signal }),
  restoreMediaReplacement: (id: string, replacementId: string, basis: MediaReplacementBasis) => request<ReplaceMediaResponse>(`/api/projects/${encodeURIComponent(id)}/media-replacements/${encodeURIComponent(replacementId)}/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(basis),
  }),
  deleteMediaReplacement: (id: string, replacementId: string, basis: MediaReplacementBasis) => request<void>(`/api/projects/${encodeURIComponent(id)}/media-replacements/${encodeURIComponent(replacementId)}`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(basis),
  }),
  startTranscribeJob: (projectId: string, transcriptionContext: TranscriptionContext, expectedMedia: MediaReplacementBasis['expectedMedia'], force = false, generationModel?: CaptionGenerationModel) => jobMutation(() => request<ProcessingJob>('/api/jobs/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, transcriptionContext, force, expectedMedia, generationModel }),
  })),
  startTimingRebuild: (projectId: string, expectedUpdatedAt: string, expectedMedia: MediaReplacementBasis['expectedMedia']) => jobMutation(() => request<ProcessingJob>('/api/jobs/rebuild-timing', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, expectedUpdatedAt, expectedMedia }),
  })),
  saveGenerationModel: (projectId: string, generationModel: CaptionGenerationModel, expectedGenerationModel: CaptionGenerationModel, expectedMedia: MediaReplacementBasis['expectedMedia']) => request<CaptionProject>(`/api/projects/${encodeURIComponent(projectId)}/generation-model`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ generationModel, expectedGenerationModel, expectedMedia }),
  }),
  startRegenerationJob: (projectId: string, startMs: number, endMs: number, transcriptionContext: TranscriptionContext, expectedMedia: MediaReplacementBasis['expectedMedia'], generationModel?: CaptionGenerationModel) => jobMutation(() => request<ProcessingJob>('/api/jobs/regenerate-range', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, startMs, endMs, transcriptionContext, expectedMedia, generationModel }),
  })),
  startRefinementJob: (projectId: string, proposalId: string, input: RegenerationRefinementInput, expectedMedia: MediaReplacementBasis['expectedMedia'], generationModel?: CaptionGenerationModel) => jobMutation(() => request<ProcessingJob>('/api/jobs/refine-proposal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, proposalId, ...input, expectedMedia, generationModel }),
  })),
  jobs: jobsRequest,
  resumeJob: (id: string) => jobMutation(() => request<ProcessingJob>(`/api/jobs/${id}/resume`, { method: 'POST' })),
  cancelJob: (id: string) => jobMutation(() => request<ProcessingJob>(`/api/jobs/${id}/cancel`, { method: 'POST' })),
  videoExportCapabilities: (projectId: string, refresh = false) => request<VideoExportCapabilities>(`/api/video-export/${projectId}/capabilities${refresh ? '?refresh=1' : ''}`),
  checkCaptionLayout: (projectId: string, input: CaptionLayoutCheckInput, signal?: AbortSignal) => request<CaptionLayoutCheckResult>(`/api/video-export/${encodeURIComponent(projectId)}/check-layout`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal,
  }),
  captionFonts: (refresh = false) => request<{ fonts: VideoExportFontCapability[] }>(`/api/video-export/fonts${refresh ? '?refresh=1' : ''}`),
  addCaptionFonts: (files: File[]) => {
    const fd = new FormData();
    files.forEach((file) => fd.append('fonts', file));
    return request<CaptionFontImportResult>('/api/video-export/fonts', { method: 'POST', body: fd });
  },
  removeCaptionFont: (fontId: string) => request<{ fonts: VideoExportFontCapability[] }>(`/api/video-export/fonts/${encodeURIComponent(fontId)}`, { method: 'DELETE' }),
  saveCaptionAppearance: (projectId: string, appearance: CaptionAppearance, expectedMedia: MediaReplacementBasis['expectedMedia'], expectedAppearance: CaptionAppearance) => request<CaptionProject>(`/api/video-export/${projectId}/appearance`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appearance, expectedMedia, expectedAppearance }),
  }),
  startVideoExportJob: (projectId: string, settings: VideoExportSettings, appearance: CaptionAppearance, expectedMedia: MediaReplacementBasis['expectedMedia'], expectedContentFingerprint: string) => jobMutation(() => request<ProcessingJob>(`/api/video-export/${projectId}/jobs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings, appearance, expectedMedia, expectedContentFingerprint }),
  })),
  startCaptionLayerJob: (projectId: string, expectedMedia: MediaReplacementBasis['expectedMedia'], expectedRevision: string) => jobMutation(() => request<ProcessingJob>(`/api/caption-layer/${encodeURIComponent(projectId)}/jobs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedMedia, expectedRevision }),
  })),
  regenerationProposal: (projectId: string, proposalId: string, signal?: AbortSignal) => request<RegenerationProposal>(`/api/projects/${projectId}/regeneration-proposals/${proposalId}`, { signal }),
  applyRegenerationProposal: (projectId: string, proposalId: string, mode: RegenerationApplyMode, editedText?: string) => request<CaptionProject>(`/api/projects/${projectId}/regeneration-proposals/${proposalId}/apply`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, editedText }),
  }),
  saveContext: (id: string, transcriptionContext: TranscriptionContext, expectedMedia: MediaReplacementBasis['expectedMedia'], expectedUpdatedAt: string) => request<CaptionProject>(`/api/projects/${id}/context`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transcriptionContext, expectedMedia, expectedUpdatedAt }),
  }),
  saveCaptions: (
    id: string,
    captions: CaptionSegment[],
    expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>,
    options: { expectedUpdatedAt: string; source?: 'manual-save' | 'autosave' | 'text-edit'; recordCorrections?: boolean; recoveryExpectedUpdatedAt?: string },
  ) => request<SaveCaptionsResponse>(`/api/projects/${id}/captions`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ captions, expectedMedia, ...options }),
  }),
  syncCaptionWords: (
    projectId: string,
    caption: CaptionSegment,
    expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>,
    signal?: AbortSignal,
    suggestEdges = false,
  ) => request<CaptionWordTimingCandidate>(`/api/projects/${projectId}/caption-word-timing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ caption, expectedMedia, ...(suggestEdges ? { suggestEdges } : {}) }),
    signal,
  }),
  applyWordHighlightBatch: (
    projectId: string,
    expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>,
    changes: Array<{ before: CaptionSegment; after: CaptionSegment }>,
    action: 'apply' | 'undo' = 'apply',
    intent?: 'apply' | 'follow',
  ) => request<{ project: CaptionProject; appliedCount: number }>(`/api/projects/${projectId}/caption-word-timing/batch-apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedMedia, changes, action, intent }),
  }),
  updateWordHighlightFollow: (
    projectId: string,
    expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>,
    action: 'arm' | 'revoke',
    epoch?: string,
  ) => request<{ wordHighlightFollow: WordHighlightFollow | null; updatedAt: string }>(`/api/projects/${projectId}/word-highlight-follow`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedMedia, action, epoch }),
  }),
  prepareWordHighlights: (projectId: string, expectedMedia: MediaReplacementBasis['expectedMedia'], signal: AbortSignal) =>
    request<{ ready: true; durationMs: number; mediaFingerprint: string }>(`/api/projects/${projectId}/caption-word-timing/prepare`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedMedia }), signal,
    }),
  checkWordHighlightCandidates: (projectId: string, expectedMedia: MediaReplacementBasis['expectedMedia'], ids: string[], signal: AbortSignal) =>
    request<{ engine: 'word-highlight-v1'; results: WordHighlightCandidateResult[] }>(`/api/projects/${projectId}/caption-word-timing/candidates`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedMedia, ids }), signal,
    }),
  publishPreparedWordHighlights: (
    projectId: string,
    expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>,
    intent: 'apply' | 'follow',
    epoch: string,
    preparedKeys: string[],
    requestId: string,
    signal?: AbortSignal,
  ) => request<{
    project: CaptionProject;
    appliedCount: number;
    applied: WordHighlightAppliedChange[];
    unchanged: string[];
    kept: string[];
  }>(`/api/projects/${projectId}/caption-word-timing/batch-apply`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedMedia, mode: 'prepared', intent, epoch, preparedKeys, requestId }), signal,
  }),
  readWordHighlightPublication: (
    projectId: string, expectedMedia: MediaReplacementBasis['expectedMedia'], requestId: string, signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({ filename: expectedMedia.filename, size: String(expectedMedia.size) });
    return request<WordHighlightReceipt>(`/api/projects/${projectId}/caption-word-timing/publication/${requestId}?${query}`, { signal });
  },
  previewGrouping: (id: string, mode: CaptionMode, maxChars: number, expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>, expectedUpdatedAt: string, atMs: number, signal: AbortSignal) =>
    request<GroupingPassage>(`/api/projects/${encodeURIComponent(id)}/resegment/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ mode, maxChars, expectedMedia, expectedUpdatedAt, atMs }),
    }),
  resegment: (
    id: string,
    mode: CaptionMode,
    maxChars: number | undefined,
    expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>,
    preview?: { atMs: number; digest: string },
  ) => request<CaptionProject>(`/api/projects/${id}/resegment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, maxChars, expectedMedia, preview }),
  }),
  normalizeKhmerSpacing: (id: string, expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>, expectedUpdatedAt: string) => request<CaptionProject>(`/api/projects/${id}/normalize-khmer-spacing`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedMedia, expectedUpdatedAt }),
  }),
  postprocessTiming: (id: string, settings: QaProfileSettings, expectedMedia: Pick<CaptionProject['media'], 'filename' | 'size'>, expectedUpdatedAt: string) => request<CaptionProject>(`/api/projects/${id}/postprocess-timing`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings, expectedMedia, expectedUpdatedAt }),
  }),
  history: (id: string) => request<ProjectHistoryEntry[]>(`/api/projects/${id}/history`),
  restoreHistory: (id: string, historyId: string, expectedMedia: MediaReplacementBasis['expectedMedia']) => request<CaptionProject>(`/api/projects/${id}/history/${historyId}/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedMedia }),
  }),

  profile: () => request<AppProfile>('/api/profile'),
  patchProfile: (patch: ProfilePatch) => request<AppProfile>('/api/profile', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
  }),
  saveVideoExportPreset: (name: string, settings: VideoExportSettings) => request<AppProfile>('/api/profile/video-export-presets', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, settings }),
  }),
  deleteVideoExportPreset: (id: string) => request<AppProfile>(`/api/profile/video-export-presets/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  }),
  importProfile: (profile: AppProfile) => request<AppProfile>('/api/profile/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile),
  }),
  correctionAction: (id: string, action: 'remember-global' | 'add-project' | 'ignore') => request<CorrectionActionResponse>(`/api/profile/corrections/${id}/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
  }),
  contributionStatus: () => request<ContributionStatus>('/api/contribution/status'),
  withdrawContributions: () => request<ContributionStatus>('/api/contribution/withdraw', { method: 'POST' }),
};
