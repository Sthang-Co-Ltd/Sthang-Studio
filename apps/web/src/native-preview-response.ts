import type { CaptionPreviewResult } from '@kcs/shared';
import { translate } from './i18n/translate';
import type { MessageKey, MessageParams } from './i18n/types';

const TRANSIENT_PREVIEW_STATUS = new Set([429, 502, 503, 504]);

export class CaptionPreviewResponseError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly retryable = false,
    readonly code = '',
    readonly messageMetadata?: { key: MessageKey; params?: MessageParams },
    readonly serverText = false,
  ) {
    super(message);
    this.name = 'CaptionPreviewResponseError';
  }
}

export function captionPreviewError(key: MessageKey, options: { status?: number; retryable?: boolean; params?: MessageParams } = {}) {
  const { status, retryable, params } = options;
  return new CaptionPreviewResponseError(translate('en', key, params), status, retryable, '', { key, params });
}

export async function readCaptionPreviewResponse(response: Response, fallbackKey: MessageKey): Promise<CaptionPreviewResult> {
  const status = response.status;
  const text = await response.text();
  let result: (CaptionPreviewResult & { error?: string; code?: string }) | null = null;
  if (text.trim()) {
    try {
      result = JSON.parse(text) as CaptionPreviewResult & { error?: string; code?: string };
    } catch {
      if (response.ok) throw captionPreviewError('media.caption.invalidResponse', { status, retryable: true });
      throw captionPreviewError(fallbackKey, { status, retryable: TRANSIENT_PREVIEW_STATUS.has(status), params: { status } });
    }
  }
  if (!response.ok) {
    const retryable = TRANSIENT_PREVIEW_STATUS.has(status);
    const code = typeof result?.code === 'string' ? result.code : '';
    if (typeof result?.error === 'string' && result.error.trim()) {
      throw new CaptionPreviewResponseError(result.error, status, retryable, code, undefined, true);
    }
    const key = retryable ? 'media.caption.reconnecting' : fallbackKey;
    const params = retryable ? undefined : { status };
    throw new CaptionPreviewResponseError(translate('en', key, params), status, retryable, code, { key, params });
  }
  if (!result || !Number.isFinite(result.width) || !Number.isFinite(result.height) || !Array.isArray(result.frames)) {
    throw captionPreviewError('media.caption.incompleteResponse', { status, retryable: true });
  }
  return result;
}

export function previewRequestError(reason: unknown, fallbackKey: MessageKey) {
  if (reason instanceof CaptionPreviewResponseError) return reason;
  if (reason instanceof TypeError) {
    return captionPreviewError('media.caption.connectionInterrupted', { retryable: true });
  }
  return reason instanceof Error ? new CaptionPreviewResponseError(reason.message) : captionPreviewError(fallbackKey);
}
