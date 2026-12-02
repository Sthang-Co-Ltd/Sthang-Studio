import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AppProfile,
  CaptionProject,
  CaptionSegment,
  ContributionCandidate as PublicContributionCandidate,
  ContributionStatus,
} from '@kcs/shared';
import { config } from '../config.js';
import { APP_VERSION } from '../version.js';
import { ensureNormalizedAudio, mediaFingerprint } from './cache.js';
import { jobAdmission } from './job-admission.js';
import { approvedContributionCandidates } from './contribution-core.js';
import { makeAudioChunk } from './media.js';
import { profileStore } from './profile-store.js';
import { store } from './store.js';

type ContributionCandidate = PublicContributionCandidate & {
  /** New queues bind the correction lineage and the clip to this recording. */
  sourceMediaFingerprint?: string;
  /** Older queues identified only the media open at approval. */
  mediaFingerprint?: string;
  /** Historical receipts cannot retire the identity of a later enrollment. */
  historicalWithdrawal?: true;
};

interface ContributionState {
  version: 1;
  active: boolean;
  contributorId?: string;
  withdrawalToken?: string;
  joinedAt?: string;
  consentGrantedAt?: string;
  candidates: ContributionCandidate[];
  verifiedAudioMs: number;
  withdrawalPending: boolean;
  lastSyncAt?: string;
  lastError?: string;
}

interface RemoteStatusSample {
  candidateId: string;
  status: 'submitted' | 'verified' | 'rejected' | 'withdrawn';
  receiptId?: string;
  verifiedAt?: string;
  rejectedAt?: string;
  rejectionReason?: string;
  audioDurationMs?: number;
}

const EMPTY_STATE: ContributionState = {
  version: 1,
  active: false,
  candidates: [],
  verifiedAudioMs: 0,
  withdrawalPending: false,
};
const STALE_UPLOAD_MS = 30_000;

let stateQueue: Promise<void> = Promise.resolve();
let syncInFlight: Promise<void> | null = null;

function normalizeState(value: unknown): ContributionState {
  const raw = value && typeof value === 'object' ? value as Partial<ContributionState> : {};
  const contributorId = typeof raw.contributorId === 'string' ? raw.contributorId : undefined;
  const withdrawalToken = typeof raw.withdrawalToken === 'string' ? raw.withdrawalToken : undefined;
  // Check the legacy acknowledgement before defaults, filtering or the size cap
  // could make incomplete state look like a completed contributor-wide deletion.
  const legacyWithdrawal = raw.active === false && raw.withdrawalPending === false && Boolean(contributorId && withdrawalToken)
    && Array.isArray(raw.candidates) && raw.candidates.length > 0 && raw.candidates.every((item) => item?.status === 'withdrawn');
  const allowedStatuses = new Set(['queued', 'uploading', 'submitted', 'verified', 'rejected', 'withdrawn']);
  const candidates = Array.isArray(raw.candidates)
    ? raw.candidates.filter((item): item is ContributionCandidate => Boolean(item && typeof item === 'object' && item.id && item.projectId))
      .map((item) => ({
        ...item,
        ...(item.status === 'withdrawn' && !legacyWithdrawal ? { historicalWithdrawal: true as const } : {}),
        status: allowedStatuses.has(String(item.status)) ? item.status : 'queued',
        originalText: String(item.originalText || '').slice(0, 1000),
        correctedText: String(item.correctedText || '').slice(0, 1000),
        correctionEventIds: Array.isArray(item.correctionEventIds) ? item.correctionEventIds.map(String).slice(0, 32) : [],
        attempts: Math.max(0, Math.min(100, Number(item.attempts || 0))),
      }))
      .slice(-5000)
    : [];
  return {
    version: 1,
    active: raw.active === true,
    contributorId,
    withdrawalToken,
    joinedAt: typeof raw.joinedAt === 'string' ? raw.joinedAt : undefined,
    consentGrantedAt: typeof raw.consentGrantedAt === 'string' ? raw.consentGrantedAt : undefined,
    candidates,
    verifiedAudioMs: Math.max(0, Number(raw.verifiedAudioMs || 0)),
    withdrawalPending: raw.withdrawalPending === true,
    lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : undefined,
    lastError: typeof raw.lastError === 'string' ? raw.lastError.slice(0, 300) : undefined,
  };
}

async function loadUnsafe() {
  try {
    const value = JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
    if (value?.version !== 1 || !Array.isArray(value.candidates)
      || !value.candidates.every((item: ContributionCandidate) => item && typeof item.id === 'string' && typeof item.projectId === 'string')) {
      throw new Error('Invalid contribution state');
    }
    return normalizeState(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Saved contribution data could not be read.');
    return { ...EMPTY_STATE, candidates: [] };
  }
}

async function saveUnsafe(state: ContributionState) {
  const normalized = normalizeState(state);
  await fs.mkdir(path.dirname(config.contributionStateFile), { recursive: true });
  const temp = `${config.contributionStateFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, JSON.stringify(normalized, null, 2), 'utf8');
  await fs.rename(temp, config.contributionStateFile);
  return normalized;
}

async function readState() {
  await stateQueue;
  return loadUnsafe();
}

async function mutateState<T>(operation: (state: ContributionState) => Promise<T> | T): Promise<T> {
  let resolveResult!: (value: T | PromiseLike<T>) => void;
  let rejectResult!: (reason?: unknown) => void;
  const result = new Promise<T>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  const task = stateQueue.then(async () => {
    try {
      const state = await loadUnsafe();
      const value = await operation(state);
      await saveUnsafe(state);
      resolveResult(value);
    } catch (error) {
      rejectResult(error);
    }
  });
  stateQueue = task.catch(() => {});
  return result;
}

function ensureIdentity(state: ContributionState) {
  if (!state.contributorId) state.contributorId = crypto.randomUUID();
  if (!state.withdrawalToken) state.withdrawalToken = crypto.randomBytes(32).toString('base64url');
}

function minimizeRemoteCandidate(candidate: ContributionCandidate): ContributionCandidate {
  return {
    ...candidate,
    mediaFingerprint: undefined,
    sourceMediaFingerprint: undefined,
    correctionEventIds: [],
    originalText: '',
    correctedText: '',
  };
}

function publicStatus(profile: AppProfile, state: ContributionState): ContributionStatus {
  const count = (status: ContributionCandidate['status']) => state.candidates.filter((item) => item.status === status).length;
  return {
    consent: profile.preferences.khmerContributionConsent || 'unset',
    endpointConfigured: Boolean(config.contributionEndpoint),
    contributorEnrolled: Boolean(state.contributorId || state.withdrawalToken),
    queued: count('queued') + count('uploading'),
    submitted: count('submitted'),
    verified: count('verified'),
    rejected: count('rejected'),
    withdrawn: count('withdrawn'),
    verifiedAudioMs: state.verifiedAudioMs,
    withdrawalPending: state.withdrawalPending,
    joinedAt: state.joinedAt,
    lastSyncAt: state.lastSyncAt,
    lastError: state.lastError,
  };
}

async function syncConsentState() {
  return mutateState(async (state) => {
    // A status read or PATCH receipt may belong to an older tab. Read the
    // durable choice inside the queue before activating any local work.
    const consent = (await profileStore.get()).preferences.khmerContributionConsent;
    if (consent === 'granted') {
      if (state.withdrawalPending) return;
      if (!state.active && state.candidates.length > 0
        && state.candidates.every((item) => item.status === 'withdrawn' && !item.historicalWithdrawal)) {
        state.contributorId = undefined;
        state.withdrawalToken = undefined;
      }
      ensureIdentity(state);
      if (!state.active) {
        const now = new Date().toISOString();
        state.active = true;
        state.joinedAt ||= now;
        // This timestamp deliberately prevents pre-consent corrections from being harvested later.
        state.consentGrantedAt = now;
      }
      return;
    }
    state.active = false;
    state.consentGrantedAt = undefined;
    // Drop never-started local work immediately. Preserve an in-flight upload only
    // until its network result is known, then minimize it to remote receipt/status metadata.
    state.candidates = state.candidates
      .filter((item) => item.status === 'uploading' || !['queued', 'rejected'].includes(item.status))
      .map((item) => item.status === 'uploading' || ['submitted', 'verified', 'withdrawn'].includes(item.status)
        ? minimizeRemoteCandidate(item)
        : item);
  });
}

async function fetchContributorJson<T>(url: string, init: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
    if (!response.ok) throw new Error('Contribution service request failed.');
    return await response.json() as T;
  } finally {
    controller.abort();
    clearTimeout(timeout);
  }
}

async function uploadCandidateForMedia(state: ContributionState, candidate: ContributionCandidate) {
  if (!config.contributionEndpoint || !state.contributorId || !state.withdrawalToken) return null;
  const project = await store.get(candidate.projectId);
  if (!project) return null;
  const fingerprint = mediaFingerprint(project);
  if ((candidate.sourceMediaFingerprint ?? candidate.mediaFingerprint) !== fingerprint) return null;
  if (!candidate.sourceMediaFingerprint && project.mediaAlignment) {
    // Pre-upgrade queues could stamp replacement audio onto an older edit.
    const events = (await profileStore.get()).correctionEvents;
    if (!candidate.correctionEventIds.length || !candidate.correctionEventIds.every((id) => events.some((event) =>
      event.id === id && event.projectId === project.id && event.captionId === candidate.captionId
      && event.sourceMediaFingerprint === fingerprint))) return null;
  }
  const normalized = await ensureNormalizedAudio(project);
  const paddingMs = 180;
  const clipStartMs = Math.max(0, candidate.startMs - paddingMs);
  const clipEndMs = Math.min(normalized.durationMs, candidate.endMs + paddingMs);
  const clipDurationMs = Math.max(1, clipEndMs - clipStartMs);
  await fs.mkdir(config.contributionTempDir, { recursive: true });
  const tempPath = path.join(config.contributionTempDir, `${candidate.id}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.wav`);
  try {
    const chunk = await makeAudioChunk(normalized.outputPath, tempPath, clipStartMs, clipDurationMs);
    const audio = await fs.readFile(chunk.outputPath);
    if (audio.length < 44 || audio.length > 1_200_000) throw new Error('Contribution clip is outside the supported size range.');
    const audioSha256 = crypto.createHash('sha256').update(audio).digest('hex');
    const result = await fetchContributorJson<{ receiptId?: string }>(`${config.contributionEndpoint}/v1/contributions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sthang-Contributor-Token': state.withdrawalToken,
      },
      body: JSON.stringify({
        schemaVersion: 1,
        contributorId: state.contributorId,
        candidateId: candidate.id,
        captionStartMs: candidate.startMs,
        captionEndMs: candidate.endMs,
        clipStartMs,
        clipEndMs,
        originalText: candidate.originalText,
        correctedText: candidate.correctedText,
        sourceTimingSource: candidate.sourceTimingSource,
        sourceTextModel: candidate.sourceTextModel,
        sourceEngineVersion: candidate.sourceEngineVersion,
        appVersion: APP_VERSION,
        audioDurationMs: chunk.durationMs,
        audioSha256,
        audioBase64: audio.toString('base64'),
      }),
    });
    if (!result.receiptId) throw new Error('Contribution service response was incomplete.');
    return { receiptId: String(result.receiptId).slice(0, 120) };
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function fetchRemoteStatuses(state: ContributionState) {
  if (!config.contributionEndpoint || !state.contributorId || !state.withdrawalToken) return [] as RemoteStatusSample[];
  if (!state.candidates.some((item) => ['submitted', 'verified', 'rejected'].includes(item.status))) return [] as RemoteStatusSample[];
  const value = await fetchContributorJson<{ samples?: RemoteStatusSample[] }>(`${config.contributionEndpoint}/v1/contributors/${encodeURIComponent(state.contributorId)}/status`, {
    headers: { 'X-Sthang-Contributor-Token': state.withdrawalToken },
  });
  return Array.isArray(value.samples) ? value.samples.slice(0, 5000) : [];
}

async function applyRemoteStatuses(remoteSamples: RemoteStatusSample[]) {
  const remote = new Map(remoteSamples.map((item) => [item.candidateId, item]));
  await mutateState((state) => {
    let verifiedAudioMs = 0;
    state.candidates = state.candidates.map((candidate) => {
      const item = remote.get(candidate.id);
      if (!item) {
        if (candidate.status === 'verified') verifiedAudioMs += Math.max(0, candidate.endMs - candidate.startMs);
        return candidate;
      }
      if (item.status === 'verified') verifiedAudioMs += Math.max(0, Number(item.audioDurationMs || candidate.endMs - candidate.startMs));
      return minimizeRemoteCandidate({
        ...candidate,
        status: item.status,
        receiptId: item.receiptId || candidate.receiptId,
        verifiedAt: item.verifiedAt,
        rejectedAt: item.rejectedAt,
        rejectionReason: item.rejectionReason ? String(item.rejectionReason).slice(0, 160) : undefined,
      });
    });
    state.verifiedAudioMs = verifiedAudioMs;
  });
}

async function sendWithdrawal(state: ContributionState) {
  if (!state.withdrawalPending || !config.contributionEndpoint || !state.contributorId || !state.withdrawalToken) return false;
  const result = await fetchContributorJson<{ withdrawn?: boolean }>(`${config.contributionEndpoint}/v1/contributors/${encodeURIComponent(state.contributorId)}/withdraw`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sthang-Contributor-Token': state.withdrawalToken,
    },
    body: '{}',
  });
  if (result.withdrawn !== true) throw new Error('Contribution deletion could not be confirmed yet.');
  return true;
}

async function recoverStaleUploads() {
  const cutoff = Date.now() - STALE_UPLOAD_MS;
  await mutateState((state) => {
    state.candidates = state.candidates.flatMap((candidate) => {
      if (candidate.status !== 'uploading') return [candidate];
      const attemptTime = Date.parse(candidate.lastAttemptAt || '');
      if (Number.isFinite(attemptTime) && attemptTime > cutoff) return [candidate];
      if (!state.active) return [];
      return [{ ...candidate, status: 'queued' as const }];
    });
  });
}

async function claimQueuedCandidate(candidateId: string) {
  return mutateState((state) => {
    if (!state.active || state.withdrawalPending) return null;
    ensureIdentity(state);
    const candidate = state.candidates.find((item) => item.id === candidateId && item.status === 'queued');
    if (!candidate) return null;
    candidate.status = 'uploading';
    candidate.attempts += 1;
    candidate.lastAttemptAt = new Date().toISOString();
    return {
      state: {
        ...state,
        candidates: state.candidates.map((item) => ({ ...item, correctionEventIds: [...item.correctionEventIds] })),
      },
      candidate: { ...candidate, correctionEventIds: [...candidate.correctionEventIds] },
    };
  });
}

async function settleUploadFailure(candidateId: string) {
  await mutateState((state) => {
    const index = state.candidates.findIndex((item) => item.id === candidateId && item.status === 'uploading');
    if (index < 0) return;
    const [candidate] = state.candidates.splice(index, 1);
    if (state.active) state.candidates.push({ ...candidate, status: 'queued' });
  });
}

async function syncPendingInternal() {
  if (!config.contributionEndpoint) return;
  try {
    await recoverStaleUploads();
    const initial = await readState();
    if (initial.withdrawalPending) {
      if (await sendWithdrawal(initial)) {
        await mutateState((state) => {
          if (!state.withdrawalPending) return;
          state.candidates = state.candidates.map((item) => minimizeRemoteCandidate({ ...item, status: 'withdrawn' }));
          state.verifiedAudioMs = 0;
          // A confirmed withdrawal permanently retires the remote identity.
          // Keep it through failures so later attempts authenticate the cleanup.
          state.contributorId = undefined;
          state.withdrawalToken = undefined;
          state.withdrawalPending = false;
          state.lastSyncAt = new Date().toISOString();
          state.lastError = undefined;
        });
      }
      return;
    }

    const profile = await profileStore.get();
    if ((profile.preferences.khmerContributionConsent || 'unset') !== 'granted' || !initial.active) return;

    // Failures move to the tail across syncs. Check the live queue so approvals
    // arriving during this sync can still use its remaining slots.
    const attempted = new Set<string>();
    let uploadFailed = false;
    while (attempted.size < 8) {
      const queued = (await readState()).candidates.find((item) => item.status === 'queued' && !attempted.has(item.id));
      if (!queued) break;
      attempted.add(queued.id);
      // Keep admission through settlement so moving a project to the bin cannot
      // race a claimed clip or discard a receipt that just arrived.
      await jobAdmission.runForProject(queued.projectId, async () => {
        const claimed = await claimQueuedCandidate(queued.id);
        if (!claimed) return;
        let uploaded: { receiptId: string } | null;
        try {
          uploaded = await uploadCandidateForMedia(claimed.state, claimed.candidate);
        } catch {
          await settleUploadFailure(claimed.candidate.id);
          uploadFailed = true;
          return;
        }
        await mutateState((state) => {
          const candidate = state.candidates.find((item) => item.id === claimed.candidate.id);
          if (!candidate || candidate.status !== 'uploading') return;
          if (!uploaded) {
            state.candidates = state.candidates.filter((item) => item.id !== candidate.id);
            return;
          }
          candidate.status = 'submitted';
          candidate.receiptId = uploaded.receiptId;
          candidate.submittedAt = new Date().toISOString();
          Object.assign(candidate, minimizeRemoteCandidate(candidate));
        });
      });
    }

    const latest = await readState();
    const remote = await fetchRemoteStatuses(latest);
    if (remote.length) await applyRemoteStatuses(remote);
    await mutateState((state) => {
      state.lastSyncAt = new Date().toISOString();
      state.lastError = uploadFailed ? 'Some eligible corrections remain queued for another sync.' : undefined;
    });
  } catch {
    await mutateState((state) => {
      state.lastError = 'Contribution service unavailable; eligible corrections remain queued safely on this computer.';
    }).catch(() => {});
  }
}

async function syncPending() {
  if (syncInFlight) return syncInFlight;
  syncInFlight = syncPendingInternal().finally(() => { syncInFlight = null; });
  return syncInFlight;
}

export const contributionStore = {
  syncConsent: syncConsentState,

  async captureApprovedCorrections(project: CaptionProject, before: CaptionSegment[], after: CaptionSegment[]) {
    const profile = await profileStore.get();
    if ((profile.preferences.khmerContributionConsent || 'unset') !== 'granted') return [];
    const created = await mutateState((state) => {
      if (!state.active || !state.consentGrantedAt || state.withdrawalPending) return [] as ContributionCandidate[];
      const candidates = approvedContributionCandidates({
        project,
        before,
        after,
        correctionEvents: profile.correctionEvents,
        consentGrantedAt: state.consentGrantedAt,
        mediaFingerprint: mediaFingerprint(project),
      });
      if (!candidates.length) return [] as ContributionCandidate[];
      const known = new Set(state.candidates.map((item) => item.id));
      const next = candidates.filter((item) => !known.has(item.id)).map((item) => ({ ...item, sourceMediaFingerprint: mediaFingerprint(project) }));
      if (next.length) state.candidates = [...state.candidates, ...next].slice(-5000);
      return next;
    });
    if (created.length) void syncPending();
    return created;
  },

  async status(profile?: AppProfile) {
    const currentProfile = profile || await profileStore.get();
    const consent = currentProfile.preferences.khmerContributionConsent || 'unset';
    let state = await readState();
    if ((consent === 'granted') !== state.active && !state.withdrawalPending) {
      await syncConsentState();
      state = await readState();
    }
    return publicStatus(currentProfile, state);
  },

  syncPending,

  async removeProject(projectId: string) {
    await mutateState(async (state) => {
      const candidateIds = new Set(state.candidates.filter((item) => item.projectId === projectId).map((item) => item.id));
      if (candidateIds.size) {
        const names = await fs.readdir(config.contributionTempDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        for (const name of names) {
          const match = /^([A-Za-z0-9_-]+)\.\d+\.[a-f0-9]{8}\.wav$/u.exec(name);
          if (match && candidateIds.has(match[1])) await fs.rm(path.join(config.contributionTempDir, name), { force: true });
        }
      }
      state.candidates = state.candidates
        .filter((item) => item.projectId !== projectId || !['queued', 'rejected'].includes(item.status))
        .map((item) => item.projectId === projectId && item.status !== 'queued' ? minimizeRemoteCandidate(item) : item);
    });
  },

  async requestWithdrawal() {
    await mutateState((state) => {
      const hasRemoteEvidence = Boolean(state.contributorId || state.withdrawalToken)
        || state.candidates.some((item) => ['uploading', 'submitted', 'verified'].includes(item.status));
      state.active = false;
      state.consentGrantedAt = undefined;
      state.candidates = state.candidates
        .filter((item) => ['uploading', 'submitted', 'verified'].includes(item.status))
        .map(minimizeRemoteCandidate);
      state.withdrawalPending = hasRemoteEvidence;
    });
    void syncPending();
    return readState();
  },
};
