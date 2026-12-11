import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CaptionPreviewResult } from '@kcs/shared';
import { config } from '../config.js';
import { invalidateCaptionOverflowCache } from './caption-overflow.js';
import { previewFrameCache } from './preview-frame-cache.js';
import { preparePreviewFonts } from './caption-renderer.js';
import type { FontLease } from './preview-font-cache.js';
import { NativePreviewWorker, PreviewTransportError, diagnostics, type FrameInput, type PreviewScope } from './native-preview-worker.js';
export { PreviewPngReader, previewSample, previewSeedPacket, type PreviewScope } from './native-preview-worker.js';

const workers = new Set<NativePreviewWorker>();
const admittedRequests = new Set<{ projectId: string; controller: AbortController }>();
/** Register before capability discovery so invalidation also covers requests
 * which have not allocated a worker yet. Release on every HTTP exit path.
 */
export function trackCaptionPreviewRequest(projectId: string) {
  const request = { projectId, controller: new AbortController() };
  admittedRequests.add(request);
  return { signal: request.controller.signal, release: () => { admittedRequests.delete(request); } };
}
let allocation: Promise<void> = Promise.resolve();
let fallbackUntil = 0;
export function persistentPreviewDiagnostics() { return { ...diagnostics, workers: workers.size }; }

const maxConcurrentRenders = 2;
const busy = () => new Error('Caption preview is busy. Try again shortly.');
interface Admission {
  projectId?: string;
  invalidation: AbortController;
  done: Promise<void>;
  finish(): void;
  worker?: NativePreviewWorker;
  claim?: NativePreviewWorker;
  oneShot?: boolean;
}
const requests = new Set<Admission>();
function claimed(worker: NativePreviewWorker, except?: Admission) {
  return [...requests].some((request) => request !== except && request.claim === worker);
}

/** A disconnected request hands its slot to the drain. Exactly one successor
 * can claim that slot, including during font staging and native process close. */
export function admitCaptionPreview(scope: PreviewScope | undefined, width: number, height: number, focus: boolean, persistent: boolean) {
  const orphaned = [...workers].filter((worker) => worker.draining && !worker.closing && !claimed(worker));
  const activeRenders = requests.size + [...workers].filter((worker) =>
    (worker.draining || worker.closing) && ![...requests].some((request) => request.worker === worker || request.claim === worker)).length;
  const match = persistent && orphaned.find((worker) => worker.scope.projectId === scope?.projectId
    && worker.width === width && worker.height === height && worker.focus === focus);
  const claim = match || (activeRenders >= maxConcurrentRenders ? orphaned[0] : undefined);
  if (activeRenders >= maxConcurrentRenders && !claim) throw busy();
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const request: Admission = { projectId: scope?.projectId, claim, done, finish, invalidation: new AbortController() };
  requests.add(request);
  return request;
}

export function releaseCaptionPreview(request: Admission) {
  if (requests.delete(request)) request.finish();
}

function serialized<T>(work: () => Promise<T>) {
  const task = allocation.then(work);
  allocation = task.then(() => {}, () => {});
  return task;
}

function waitForDrain(drain: NonNullable<NativePreviewWorker['draining']>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(signal.reason); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Caption preview timed out waiting for the previous frame.'));
    }, Math.max(0, Math.ceil(drain.deadline - performance.now())));
    signal.addEventListener('abort', abort, { once: true });
    void drain.done.then(() => { cleanup(); resolve(); });
  });
}

export async function renderPersistentCaptionPreview(input: FrameInput, width: number, height: number, alphaMode: boolean,
  scope: PreviewScope, clientSignal = AbortSignal.any([]), invalidation = AbortSignal.any([]), admission?: Admission): Promise<CaptionPreviewResult | null> {
  clientSignal.throwIfAborted();
  invalidation.throwIfAborted();
  if (Date.now() < fallbackUntil) return null;
  const focus = Boolean(input.focusIndices?.length);
  const request = admission ?? admitCaptionPreview(scope, width, height, focus, true);
  const invalidationSignal = AbortSignal.any([invalidation, request.invalidation.signal]);
  const signal = AbortSignal.any([clientSignal, invalidationSignal]);
  const parent = path.join(config.exportDir, '.working');
  const directory = path.join(parent, `preview-session-${randomBytes(8).toString('hex')}`);
  let lease: FontLease | undefined;
  let transferred = false;
  try {
    lease = await preparePreviewFonts(directory, input.appearance);
    const key = JSON.stringify([scope.projectId, scope.mediaIdentity, width, height, lease.directory, focus, config.ffmpegPath, alphaMode]);
    for (;;) {
      const selected = await serialized(async () => {
        signal.throwIfAborted();
        const exact = [...workers].filter((item) => item.key === key && !item.closing);
        const draining = exact.find((item) => item.draining && !claimed(item, request));
        if (draining) {
          request.claim = draining;
          return { drain: draining.draining! };
        }
        const reserved = request.claim;
        if (reserved?.key === key && reserved.closing) throw new Error('Caption preview cancelled.');
        if (reserved && reserved.key !== key) {
          await reserved.dispose();
          request.claim = undefined;
          return {};
        }
        // Stale media must retire even when another worker already matches.
        const idle = () => [...workers].filter((item) => !item.busy && !claimed(item, request)).sort((a, b) => a.touched - b.touched);
        const stale = idle().find((item) => item.scope.projectId === scope.projectId && item.scope.mediaIdentity !== scope.mediaIdentity);
        if (stale) {
          await stale.dispose();
          return {};
        }
        signal.throwIfAborted();
        let worker = exact.find((item) => !item.busy && !item.closing && !claimed(item, request));
        if (!worker) {
          if (exact.some((item) => item.draining || claimed(item, request))) throw busy();
          const oneShots = [...requests].filter((item) => item.oneShot).length;
          if (workers.size + oneShots >= maxConcurrentRenders) {
            const item = idle()[0];
            if (!item) throw busy();
            await item.dispose();
            return {};
          }
          worker = new NativePreviewWorker(scope, key, directory, lease!, width, height, focus, alphaMode, config.ffmpegPath,
            (closed) => workers.delete(closed));
          workers.add(worker);
          transferred = true;
        }
        worker.reserve();
        request.worker = worker;
        request.claim = undefined;
        if (transferred) {
          try {
            await fs.mkdir(directory, { recursive: true });
            diagnostics.sessionDirectories++;
          } catch (error) {
            await worker.dispose();
            throw error;
          }
        }
        return { worker };
      });
      if (selected.drain) {
        await waitForDrain(selected.drain, signal);
      }
      if (!selected.worker) continue;
      try {
        return await selected.worker.render(input, clientSignal, invalidationSignal, () => releaseCaptionPreview(request));
      } catch (error) {
        if (signal.aborted || !(error instanceof PreviewTransportError)) throw error;
        fallbackUntil = Date.now() + 60_000;
        diagnostics.fallbacks++;
        return null;
      }
    }
  } finally {
    if (!transferred) {
      lease?.release();
      // Cached font staging creates no session directory. Isolated staging may.
      if (!lease?.fontEvidence) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
    if (!admission) releaseCaptionPreview(request);
  }
}

export function prepareOneShotCaptionPreview(request: Admission, signal: AbortSignal) {
  return serialized(async () => {
    signal.throwIfAborted();
    if (request.claim) await request.claim.dispose();
    request.claim = undefined;
    request.worker = undefined;
    await Promise.all([...workers].filter((worker) => !worker.busy && !claimed(worker)).map((worker) => worker.dispose()));
    signal.throwIfAborted();
    if (workers.size + [...requests].filter((item) => item.oneShot).length >= maxConcurrentRenders) throw busy();
    request.oneShot = true;
  });
}

export async function disposePersistentCaptionPreviews(projectId?: string) {
  previewFrameCache.invalidate(projectId);
  invalidateCaptionOverflowCache(projectId);
  const inFlight = [...requests].filter((item) => !projectId || item.projectId === projectId);
  for (const request of inFlight) request.invalidation.abort();
  for (const request of admittedRequests) {
    if (!projectId || request.projectId === projectId) request.controller.abort();
  }
  // Await allocations already admitted before invalidation, then cancel and await
  // process close before the caller removes project/media files.
  await allocation;
  const closing = [...workers].filter((item) => !projectId || item.scope.projectId === projectId).map((item) => item.dispose());
  await Promise.all([...closing, ...inFlight.map((request) => request.done)]);
}

process.once('exit', () => { for (const worker of workers) worker.killAtExit(); });
