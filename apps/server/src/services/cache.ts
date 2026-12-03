import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CaptionProject } from '@kcs/shared';
import { atomicJobWrite } from './job-persistence.js';
import { config } from '../config.js';
import { normalizeAudioFile, probeDefaultAudioOrdinal, probeDurationMs, waveDurationMs } from './media.js';
import { invalidateWindowTimingAudio } from './local-timing.js';
import { wordHighlightCandidateStore } from './word-highlight-candidate-store.js';
import { wordHighlightPublicationReceipts } from './word-highlight-publication-receipts.js';

// Audio preparation needs no caption, transcript, appearance, or context payload.
type ProjectMedia = Pick<CaptionProject, 'id' | 'media'>;

interface AudioCacheMeta {
  mediaFingerprint: string;
  durationMs: number;
  cachedAt: string;
  audioOrdinal?: number;
}

interface StageCacheEnvelope<T> {
  signature: string;
  createdAt: string;
  value: T;
}

export interface NormalizedAudioResult {
  dir: string;
  outputPath: string;
  durationMs: number;
  fingerprint: string;
  audioOrdinal?: number;
  cacheHit: boolean;
  cachedAt: string;
}
const normalizedAudioInFlight = new Map<string, { fingerprint: string; promise: Promise<NormalizedAudioResult> }>();

export function mediaFingerprint(project: ProjectMedia) {
  return crypto
    .createHash('sha256')
    .update(`${project.media.filename}:${project.media.size}:${project.media.originalName}`)
    .digest('hex')
    .slice(0, 24);
}

export function stageSignature(value: unknown) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

export function projectCacheDir(projectId: string) {
  return path.join(config.cacheDir, projectId);
}

async function validatedWaveDuration(outputPath: string) {
  try {
    const stat = await fs.stat(outputPath);
    if (!stat.isFile() || stat.size < 44) return null;
    const fastDuration = await waveDurationMs(outputPath);
    if (fastDuration != null) return fastDuration >= 100 ? fastDuration : null;
    const durationMs = await probeDurationMs(outputPath);
    return Number.isFinite(durationMs) && durationMs >= 100 ? durationMs : null;
  } catch {
    return null;
  }
}

async function ensureNormalizedAudioInternal(project: ProjectMedia, options: { force?: boolean } = {}) {
  const dir = projectCacheDir(project.id);
  const outputPath = path.join(dir, 'normalized.wav');
  const metaPath = path.join(dir, 'audio-meta.json');
  const fingerprint = mediaFingerprint(project);
  let meta: AudioCacheMeta | null = null;

  try {
    meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as AudioCacheMeta;
  } catch {
    meta = null;
  }

  const sameMedia = meta?.mediaFingerprint === fingerprint;
  let audioOrdinalMismatch = false;
  if (!options.force && sameMedia && meta && meta.durationMs > 0) {
    const verifiedDuration = await validatedWaveDuration(outputPath);
    if (verifiedDuration) {
      let audioOrdinal = typeof meta.audioOrdinal === 'number' && Number.isInteger(meta.audioOrdinal) && meta.audioOrdinal >= 0
        ? meta.audioOrdinal
        : undefined;
      let metaDirty = false;
      if (audioOrdinal === undefined) {
        // An old WAV proves track 0 was normalized, not that track 0 is the
        // source's default. Leave the legacy metadata intact on probe failure.
        const probed = await probeDefaultAudioOrdinal(path.join(config.uploadDir, project.media.filename))
          .catch(() => { throw new Error('Studio could not verify the default audio track. Try again.'); });
        if (probed === null) throw new Error('The uploaded media does not contain usable audio.');
        if (probed !== 0) {
          audioOrdinalMismatch = true;
          console.warn(`[audio cache] Legacy normalized WAV for project ${project.id} used track 0:a:0 instead of default track 0:a:${probed}; rebuilding it.`);
        } else {
          audioOrdinal = 0;
          meta.audioOrdinal = 0;
          metaDirty = true;
        }
      }
      if (!audioOrdinalMismatch) {
        if (Math.abs(verifiedDuration - meta.durationMs) > 250) {
          meta.durationMs = verifiedDuration;
          metaDirty = true;
        }
        if (metaDirty) {
          await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
        }
        return { dir, outputPath, durationMs: verifiedDuration, fingerprint, audioOrdinal: audioOrdinal ?? 0, cacheHit: true, cachedAt: meta.cachedAt };
      }
    } else {
      console.warn(`[audio cache] Invalid normalized WAV for project ${project.id}; rebuilding it.`);
    }
  }

  if (!sameMedia || audioOrdinalMismatch) {
    if (audioOrdinalMismatch) {
      wordHighlightCandidateStore.invalidateProject(project.id);
      await invalidateWindowTimingAudio(outputPath, project.id);
    }
    await fs.rm(dir, { recursive: true, force: true });
  } else {
    await fs.mkdir(dir, { recursive: true });
    await Promise.all([
      fs.rm(outputPath, { force: true }),
      fs.rm(metaPath, { force: true }),
    ]);
  }

  await fs.mkdir(dir, { recursive: true });
  const normalized = await normalizeAudioFile(path.join(config.uploadDir, project.media.filename), outputPath);
  const verifiedDuration = normalized.durationMs;
  const nextMeta: AudioCacheMeta = {
    mediaFingerprint: fingerprint,
    durationMs: verifiedDuration,
    cachedAt: new Date().toISOString(),
    audioOrdinal: normalized.audioOrdinal,
  };
  await fs.writeFile(metaPath, JSON.stringify(nextMeta, null, 2), 'utf8');
  return { dir, outputPath, durationMs: verifiedDuration, fingerprint, audioOrdinal: normalized.audioOrdinal, cacheHit: false, cachedAt: nextMeta.cachedAt };
}

export async function ensureNormalizedAudio(project: ProjectMedia, options: { force?: boolean } = {}): Promise<NormalizedAudioResult> {
  const fingerprint = mediaFingerprint(project);
  const existing = normalizedAudioInFlight.get(project.id);
  if (existing) {
    if (!options.force && existing.fingerprint === fingerprint) return existing.promise;
    // Different replacement media and forced refreshes share the same output path.
    // Serialize them so an older FFmpeg process can never overwrite a newer file.
    await existing.promise.catch(() => {});
  }

  const promise = ensureNormalizedAudioInternal(project, options);
  normalizedAudioInFlight.set(project.id, { fingerprint, promise });
  try {
    return await promise;
  } finally {
    if (normalizedAudioInFlight.get(project.id)?.promise === promise) normalizedAudioInFlight.delete(project.id);
  }
}

export async function writeStageCache<T>(projectId: string, name: 'gemini' | 'timing', signature: string, value: T) {
  const dir = projectCacheDir(projectId);
  const envelope: StageCacheEnvelope<T> = { signature, createdAt: new Date().toISOString(), value };
  try {
    await atomicJobWrite(path.join(dir, `${name}-stage.json`), JSON.stringify(envelope));
    return envelope;
  } catch {
    // The completed stage is still usable in memory.
    return null;
  }
}

export async function readStageCache<T>(projectId: string, name: 'gemini' | 'timing', signature: string): Promise<StageCacheEnvelope<T> | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(projectCacheDir(projectId), `${name}-stage.json`), 'utf8')) as StageCacheEnvelope<T>;
    if (!parsed || parsed.signature !== signature || !parsed.createdAt || parsed.value == null) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function cacheDuration(projectId: string) {
  const filePath = path.join(projectCacheDir(projectId), 'normalized.wav');
  try {
    return (await waveDurationMs(filePath)) ?? await probeDurationMs(filePath);
  } catch {
    return null;
  }
}

export async function invalidateProjectCache(projectId: string) {
  const { invalidateVideoExportCapabilityCache } = await import('./video-export.js');
  invalidateVideoExportCapabilityCache();
  wordHighlightCandidateStore.invalidateProject(projectId);
  wordHighlightPublicationReceipts.invalidateProject(projectId);
  const { invalidateMediaPreview } = await import('./media-preview.js');
  await invalidateMediaPreview(projectId);
  const { disposePersistentCaptionPreviews } = await import('./persistent-caption-preview.js');
  await disposePersistentCaptionPreviews(projectId);
  const existing = normalizedAudioInFlight.get(projectId);
  if (existing) await existing.promise.catch(() => {});
  await invalidateWindowTimingAudio(path.join(projectCacheDir(projectId), 'normalized.wav'), projectId);
  await fs.rm(projectCacheDir(projectId), { recursive: true, force: true });
}
