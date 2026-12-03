import type { CaptionAppearance, CaptionPreviewFrame, CaptionRenderState, VideoResolutionPreset } from '@kcs/shared';
import { decodePreviewBatch, MAX_CACHED_PREVIEW_BYTES, MAX_DECODE_BYTES, type ImageFrame } from './native-preview-cache';
import { captionPreviewError, CaptionPreviewResponseError, readCaptionPreviewResponse } from './native-preview-response';
import { MAX_STREAM_FRAMES } from './native-preview-scheduler';

export function parseStreamCapabilityHeader(response: Response): number {
  const value = response.headers.get('X-Studio-Preview-Stream');
  if (!value || !/^\d+$/.test(value)) return 0;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 2 ? Math.min(limit, MAX_STREAM_FRAMES) : 0;
}

export function isNativePreviewStream(response: Response) {
  return response.ok && response.body !== null && response.headers.get('content-type')?.includes('application/x-ndjson') === true;
}

type Size = { width: number; height: number };
const positiveInteger = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
function isBounds(value: unknown): value is CaptionPreviewFrame['bounds'] {
  if (value === null) return true;
  if (!value || typeof value !== 'object') return false;
  const box = value as Record<string, unknown>;
  return Number.isFinite(box.x) && Number.isFinite(box.y) && positiveInteger(box.width) && positiveInteger(box.height);
}

/** Await each consumer before reading the next frame. Returning false from
 * onFrame releases the remaining speculative work without a protocol error. */
export async function readNativePreviewStream(
  response: Response,
  onMeta: (size: Size) => void,
  onFrame: (frame: CaptionPreviewFrame) => Promise<void | false> | void | false,
  signal: AbortSignal,
): Promise<void> {
  const invalid = () => captionPreviewError('media.caption.invalidResponse', { status: response.status, retryable: true });
  const incomplete = () => captionPreviewError('media.caption.incompleteResponse', { status: response.status, retryable: true });
  if (!response.body) throw incomplete();
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let hasMeta = false;
  let done = false;
  let consumed = false;
  async function line(text: string) {
    if (!text.trim()) return;
    if (done) throw invalid();
    let event;
    try { event = JSON.parse(text); } catch { throw invalid(); }
    if (!event || typeof event !== 'object') throw invalid();
    switch (event.type) {
      case 'error': {
        if (typeof event.error !== 'string' || !event.error.trim()) throw invalid();
        const code = typeof event.code === 'string' ? event.code : '';
        const busy = /preview is busy/i.test(event.error);
        const interrupted = code === 'CAPTION_PREVIEW_STREAM_INTERRUPTED';
        throw new CaptionPreviewResponseError(event.error, busy ? 429 : response.status, busy || interrupted, code, undefined, true);
      }
      case 'meta':
        if (hasMeta || !positiveInteger(event.width) || !positiveInteger(event.height)) throw invalid();
        hasMeta = true;
        onMeta({ width: event.width, height: event.height });
        return;
      case 'frame':
        if (!hasMeta || !Number.isSafeInteger(event.atMs) || event.atMs < 0 || typeof event.png !== 'string'
          || !event.png || !isBounds(event.bounds) || (event.focusBounds !== undefined && !isBounds(event.focusBounds))) throw invalid();
        return onFrame({ atMs: event.atMs, png: event.png, bounds: event.bounds, focusBounds: event.focusBounds });
      case 'done':
        if (!hasMeta) throw incomplete();
        done = true;
        return;
      default:
        throw invalid();
    }
  }
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      let part: string;
      try { part = decoder.decode(chunk.value, { stream: !chunk.done }); } catch { throw invalid(); }
      let start = 0;
      for (;;) {
        const end = part.indexOf('\n', start);
        const fragment = end < 0 ? part.slice(start) : part.slice(start, end);
        // One maximum-size PNG plus the bounded event fields.
        if (buffer.length + fragment.length > MAX_CACHED_PREVIEW_BYTES + 4096) throw captionPreviewError('media.caption.frameLimit');
        buffer += fragment;
        if (end < 0 && !chunk.done) break;
        if (await line(buffer) === false) return;
        signal.throwIfAborted();
        buffer = '';
        if (end < 0) break;
        start = end + 1;
      }
      if (chunk.done) break;
    }
    if (!done) throw incomplete();
    consumed = true;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!consumed) cancel();
    reader.releaseLock();
  }
}

// An Image.decode already in progress cannot be cancelled by aborting fetch.
// A replacement stream waits for that one decode to release its working set.
let previousDecode = Promise.resolve();

/** Consume a negotiated response in request order, rechecking the live cache
 * after each decode. A server can still reply with ordinary JSON. */
export async function receiveNativePreviewBatch(
  response: Response, targets: CaptionRenderState[],
  identities: { keyOf(state: CaptionRenderState): string; needsFocus(state: CaptionRenderState): boolean },
  look: { appearance: CaptionAppearance; resolution: VideoResolutionPreset }, signal: AbortSignal,
  publish: (key: string, image: ImageFrame) => boolean,
  blocked: (key: string, reason: 'limit' | 'focus' | 'dimensions') => void,
) {
  let size: Size;
  let received = 0;
  let stopped = false;
  async function accept(frame: CaptionPreviewFrame): Promise<void | false> {
    signal.throwIfAborted();
    const target = targets[received];
    if (!target || target.atMs !== frame.atMs) throw captionPreviewError('media.caption.incompleteFrames', { retryable: true });
    const key = identities.keyOf(target);
    if (size.width * size.height * 4 > MAX_DECODE_BYTES) {
      blocked(key, 'dimensions');
      stopped = true;
      return false;
    }
    const decoding = previousDecode.then(() => {
      signal.throwIfAborted();
      return decodePreviewBatch({ ...size, frames: [frame] }, [target], identities, look, signal);
    });
    previousDecode = decoding.then(() => {}, () => {});
    const decoded = await decoding;
    signal.throwIfAborted();
    if ('frames' in decoded) {
      if (publish(key, decoded.frames.get(key)!)) {
        received++;
        return;
      }
      blocked(key, 'limit');
    } else if (decoded.failure === 'focus' || decoded.failure === 'limit') {
      blocked(key, decoded.failure);
    } else {
      throw captionPreviewError('media.caption.incompleteFrames', { retryable: true });
    }
    stopped = true;
    return false;
  }
  if (isNativePreviewStream(response)) {
    await readNativePreviewStream(response, (meta) => { size = meta; }, accept, signal);
  } else {
    const result = await readCaptionPreviewResponse(response, 'media.caption.renderFailedStatus');
    size = result;
    if (!positiveInteger(size.width) || !positiveInteger(size.height) || result.frames.length !== targets.length) {
      throw captionPreviewError('media.caption.incompleteFrames', { retryable: true });
    }
    for (const frame of result.frames) if (await accept(frame) === false) break;
  }
  if (!stopped && received !== targets.length) throw captionPreviewError('media.caption.incompleteFrames', { retryable: true });
}
