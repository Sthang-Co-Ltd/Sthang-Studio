import fs from 'node:fs/promises';
import path from 'node:path';
import type { CaptionProject, CaptionSegment, ProjectDeletion, ProjectStorageStatus } from '@kcs/shared';
import { beginProjectLoadingPhase, endProjectLoadingPhase } from './project-loading-observer.js';

export type JsonRead = { state: 'ok'; value: unknown } | { state: 'missing' | 'unreadable' };
export async function readStorageJson(file: string): Promise<JsonRead> {
  try {
    const reading = beginProjectLoadingPhase('file-read');
    let text: string;
    try { text = await fs.readFile(file, 'utf8'); }
    finally { endProjectLoadingPhase(reading); }
    const parsing = beginProjectLoadingPhase('parse');
    try { return { state: 'ok', value: JSON.parse(text) }; }
    finally { endProjectLoadingPhase(parsing); }
  }
  catch (error) { return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' }; }
}
export async function readMigrationMarker(file: string): Promise<'present' | 'missing' | 'unreadable'> {
  const metadata = beginProjectLoadingPhase('metadata');
  try { return (await fs.stat(file)).isFile() ? 'present' : 'unreadable'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'; }
  finally { endProjectLoadingPhase(metadata); }
}

export const PROJECT_RESTORE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function isProjectDeletion(value: unknown): value is ProjectDeletion {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { instanceId, binnedAt, restoreUntil, recordUpdatedAt, purgeStartedAt } = value as ProjectDeletion;
  return typeof instanceId === 'string' && instanceId.length > 0
    && [binnedAt, restoreUntil, recordUpdatedAt].every((date) => typeof date === 'string' && Number.isFinite(Date.parse(date)))
    && Math.abs(Date.parse(restoreUntil) - Date.parse(binnedAt) - PROJECT_RESTORE_WINDOW_MS) <= 1000
    && (purgeStartedAt === undefined || (typeof purgeStartedAt === 'string' && Number.isFinite(Date.parse(purgeStartedAt))));
}

export function isLoadableCaption(value: unknown): value is CaptionSegment {
  const row = value as Partial<CaptionSegment> | null;
  return !!row && typeof row.id === 'string' && typeof row.text === 'string'
    && Number.isFinite(row.startMs) && Number.isFinite(row.endMs);
}

/** Validate load shape only. Editorial errors and repairable cue timing stay editable. */
export function isLoadableProject(value: unknown): value is CaptionProject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as CaptionProject;
  return typeof p.id === 'string' && /[A-Za-z0-9_-]/.test(p.id) && typeof p.title === 'string'
    && typeof p.createdAt === 'string' && typeof p.updatedAt === 'string'
    && Boolean(p.media) && typeof p.media.filename === 'string' && typeof p.media.originalName === 'string'
    && typeof p.media.url === 'string' && typeof p.media.mimeType === 'string'
    && Number.isFinite(p.media.size) && p.media.size >= 0 && Array.isArray(p.captions)
    && p.captions.every(isLoadableCaption);
}

/** Upgrade only the saved choice, including during lifecycle rechecks. Leave transcript evidence intact. */
export function upgradeProjectModel(project: CaptionProject): CaptionProject {
  const saved: unknown = project.generationModel;
  return saved === 'gemini-4-hydrogen' ? { ...project, generationModel: 'gemini-helium' } : project;
}

export async function scanProjectStorage(directory: string) {
  const scanning = beginProjectLoadingPhase('scan');
  try {
  let names: string[];
  const listing = beginProjectLoadingPhase('directory');
  try { names = (await fs.readdir(directory)).filter((name) => name.endsWith('.json') && name !== 'order.json'); }
  catch { return { entries: [] as Array<{ name: string; project: CaptionProject | null }>, directoryUnreadable: true }; }
  finally { endProjectLoadingPhase(listing); }
  const entries: Array<{ name: string; project: CaptionProject | null }> = [];
  for (let index = 0; index < names.length; index += 4) {
    entries.push(...await Promise.all(names.slice(index, index + 4).map(async (name) => {
      const read = await readStorageJson(path.join(directory, name));
      const validating = beginProjectLoadingPhase('shape-validation');
      try { return { name, project: read.state === 'ok' && isLoadableProject(read.value) ? upgradeProjectModel(read.value) : null }; }
      finally { endProjectLoadingPhase(validating); }
    })));
  }
  return { entries, directoryUnreadable: false };
  } finally { endProjectLoadingPhase(scanning); }
}

export function storageStatusFromScan(scan: Awaited<ReturnType<typeof scanProjectStorage>>, loadedProjectCount: number): ProjectStorageStatus {
  const ids = scan.entries.flatMap((entry) => entry.project ? [entry.project.id] : []);
  return { schemaVersion: 1, checkedAt: new Date().toISOString(), loadedProjectCount, readableProjectCount: ids.length,
    unreadableProjectCount: scan.entries.filter((entry) => !entry.project).length, missingProjectCount: 0,
    duplicateProjectCount: ids.length - new Set(ids).size, directoryUnreadable: scan.directoryUnreadable,
    orderUnreadable: false, legacyUnreadable: false, migrationPending: false, restartRequired: false };
}
