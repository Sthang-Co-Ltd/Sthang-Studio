import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { CaptionLayerExportResult, VideoExportResult } from '@kcs/shared';

/** Written in the owning job before its verified partial file is published. */
export interface ExportPublication {
  version: 1;
  jobId: string;
  projectId: string;
  sourceMediaFilename: string;
  sourceMediaSize: number;
  result: VideoExportResult;
  sha256: string;
  contentFingerprint: string;
}

export interface CaptionLayerPublication extends Omit<ExportPublication, 'result'> {
  kind: 'caption-layer';
  result: CaptionLayerExportResult;
}

export interface ExportPublicationOwner {
  id: string;
  projectId: string;
  sourceMediaFilename?: string;
  sourceMediaSize?: number;
}

const digestPattern = /^[a-f0-9]{64}$/;
function validResult(value: unknown): value is VideoExportResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as VideoExportResult;
  return typeof result.filename === 'string' && result.filename.length <= 220
    && !/[\\/:\0]/.test(result.filename) && result.filename !== '.' && result.filename !== '..'
    && result.filename.endsWith('.mp4') && path.basename(result.filename) === result.filename
    && result.url === `/exports/${encodeURIComponent(result.filename)}`
    && Number.isSafeInteger(result.sizeBytes) && result.sizeBytes > 0
    && Number.isSafeInteger(result.width) && result.width > 0
    && Number.isSafeInteger(result.height) && result.height > 0
    && Number.isFinite(result.frameRate) && result.frameRate > 0
    && ['h264', 'hevc'].includes(result.videoCodec)
    && typeof result.encoder === 'string' && result.encoder.length > 0 && result.encoder.length <= 100
    && (result.audioCodec === null || typeof result.audioCodec === 'string' && result.audioCodec.length <= 100)
    && Number.isFinite(result.durationMs) && result.durationMs >= 0
    && typeof result.createdAt === 'string' && Number.isFinite(Date.parse(result.createdAt));
}

export function isExportPublication(value: unknown, owner: ExportPublicationOwner): value is ExportPublication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const receipt = value as ExportPublication;
  return hasPublicationIdentity(receipt, owner) && validResult(receipt.result);
}

function hasPublicationIdentity(receipt: Omit<ExportPublication, 'result'>, owner: ExportPublicationOwner) {
  return receipt.version === 1 && receipt.jobId === owner.id && receipt.projectId === owner.projectId
    && typeof owner.sourceMediaFilename === 'string' && receipt.sourceMediaFilename === owner.sourceMediaFilename
    && Number.isFinite(owner.sourceMediaSize) && receipt.sourceMediaSize === owner.sourceMediaSize
    && typeof receipt.sha256 === 'string' && digestPattern.test(receipt.sha256)
    && typeof receipt.contentFingerprint === 'string' && digestPattern.test(receipt.contentFingerprint);
}

export function isCaptionLayerPublication(value: unknown, owner: ExportPublicationOwner): value is CaptionLayerPublication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const receipt = value as CaptionLayerPublication;
  if (receipt.kind !== 'caption-layer' || !hasPublicationIdentity(receipt, owner)) return false;
  const { result } = receipt;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  return typeof result.filename === 'string' && result.filename.length <= 220
    && !/[\\/:\0\ud800-\udfff]/u.test(result.filename) && path.basename(result.filename) === result.filename
    && result.filename.endsWith('.mov') && result.url === `/exports/${encodeURIComponent(result.filename)}`
    && result.codec === 'png' && result.container === 'mov'
    && [result.sizeBytes, result.width, result.height, result.frameCount, result.uniqueStates, result.frameRateNum, result.frameRateDen]
      .every((number) => Number.isSafeInteger(number) && number > 0)
    && Number.isFinite(result.frameRate) && result.frameRate > 0
    && Number.isFinite(result.durationMs) && result.durationMs >= 0
    && typeof result.createdAt === 'string' && Number.isFinite(Date.parse(result.createdAt));
}

/** Stream a stable, regular file; never load a creator's whole video into memory. */
export async function hashExportFile(
  file: string,
  shouldCancel?: () => boolean,
  signal?: AbortSignal,
): Promise<{ sha256: string; sizeBytes: number }> {
  signal?.throwIfAborted();
  const named = await fs.lstat(file);
  if (!named.isFile() || named.isSymbolicLink()) throw new Error('The export file could not be verified.');
  const handle = await fs.open(file, 'r');
  try {
    signal?.throwIfAborted();
    const before = await handle.stat();
    if (!before.isFile() || before.ino !== named.ino || before.size !== named.size) throw new Error('The export file changed.');
    const hash = createHash('sha256');
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: 4 * 1024 * 1024 });
    let completed = false;
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('Video export hash aborted.');
      stream.destroy(reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) onAbort();
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        if (shouldCancel?.()) throw new Error('Video export cancelled.');
        hash.update(chunk);
      }
      completed = true;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (!completed && !stream.destroyed) stream.destroy();
    }
    signal?.throwIfAborted();
    const after = await handle.stat();
    const current = await fs.lstat(file);
    if (!current.isFile() || current.isSymbolicLink() || before.ino !== current.ino
      || before.size !== after.size || before.size !== current.size
      || before.mtimeMs !== after.mtimeMs || before.mtimeMs !== current.mtimeMs) throw new Error('The export file changed.');
    return { sha256: hash.digest('hex'), sizeBytes: before.size };
  } finally { await handle.close().catch(() => {}); }
}

export type ExportPublicationCheck<T = ExportPublication> = { status: 'published'; publication: T }
  | { status: 'missing' } | { status: 'uncertain' };

/** Read only the exact job-owned filename. No scan, guessed match, or new render. */
export async function verifyExportPublication(directory: string, value: unknown, owner: ExportPublicationOwner): Promise<ExportPublicationCheck> {
  if (!isExportPublication(value, owner)) return { status: 'uncertain' };
  return verifyPublicationFile(directory, value);
}

export async function verifyCaptionLayerPublication(directory: string, value: unknown, owner: ExportPublicationOwner): Promise<ExportPublicationCheck<CaptionLayerPublication>> {
  if (!isCaptionLayerPublication(value, owner)) return { status: 'uncertain' };
  return verifyPublicationFile(directory, value);
}

async function verifyPublicationFile<T extends ExportPublication | CaptionLayerPublication>(directory: string, value: T): Promise<ExportPublicationCheck<T>> {
  try {
    const checked = await hashExportFile(path.join(directory, value.result.filename));
    return checked.sizeBytes === value.result.sizeBytes && checked.sha256 === value.sha256
      ? { status: 'published', publication: value } : { status: 'uncertain' };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { status: 'missing' } : { status: 'uncertain' };
  }
}
