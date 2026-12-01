import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { GoogleGenAI } from '@google/genai';
import type { TranscriptResult, TranscriptionContext } from '@kcs/shared';
import { config } from '../config.js';
import type { ResolvedGeminiSettings } from './llm-settings.js';
import { resolveGenerationSettings } from './generation-settings.js';
import { prepareTimingLocally } from './local-timing.js';
import { currentProcessingRun } from './run-context.js';
import { readRunCheckpoint, writeRunCheckpoint } from './run-checkpoints.js';
import { canonicalizeVocabularyAliases, contextRecognitionHints, parseVocabulary, type VocabularyEntry } from './vocabulary.js';
import { GeminiRequestTimeoutError, withGeminiRequestTimeout } from './gemini-request-timeout.js';
import { canonicalGeminiModel, dedicatedTranscriptionModel, geminiTranscriptionGenerationConfig } from './gemini-model-policy.js';

const schema = {
  type: 'object',
  properties: {
    language: { type: 'string', description: 'Detected language, normally km-KH with possible English code-switching.' },
    fullText: { type: 'string', description: 'The complete verbatim transcript, preserving exactly what was said.' },
  },
  required: ['language', 'fullText']
};

export interface GeminiTranscriptionGuidance {
  /** The user-reviewed wording to preserve as a strong continuity baseline. */
  acceptedBaselineText?: string;
  /** A previous machine proposal. Useful for avoiding blind repetition on another take. */
  previousProposalText?: string;
  /** Optional user hint such as an exact proper noun, model number, or phrase. */
  accuracyHint?: string;
  /** Different listening instructions for independent/deep-verification passes. */
  variant?: 'standard' | 'alternative' | 'acoustic' | 'contextual';
  passNumber?: number;
  /** Selected interval, excluding the surrounding audio padding. */
  rangeDurationMs?: number;
}

const systemInstruction = `You are a high-fidelity Cambodian Khmer transcription engine for short-form video.
Your job is VERBATIM transcription, not rewriting.
- Never summarize, paraphrase, modernize, or replace a spoken entity with a more familiar entity.
- Use the WHOLE clip to infer its topic/domain before finalizing ambiguous names. Later context may clarify an earlier proper noun.
- Preserve Khmer as natural Khmer.
- Preserve English words, brands, product names, model names, version numbers, acronyms, and proper nouns in LATIN SCRIPT when they are spoken as those entities.
- Do not phonetically rewrite an English proper noun into Khmer merely because the surrounding sentence is Khmer.
- A protected vocabulary list is a recognition hint, not permission to invent words. Use a protected term only when acoustically/contextually plausible.
- When a protected term is spoken, reproduce its CANONICAL spelling exactly.
- Distinguish similar technology/product names. Never silently substitute a famous model/product for the one actually spoken.
- If an unfamiliar English proper noun is audible, preserve the best acoustically supported Latin-script spelling; do not 'correct' it into a better-known brand/model.
- Pay extra attention to acronyms, decimal/version numbers, model variants, person names, brand names, and short English words embedded in Khmer.
- Return only the requested response schema.`;

function buildPrompt(
  context: TranscriptionContext | undefined,
  entries: VocabularyEntry[],
  guidance: GeminiTranscriptionGuidance | undefined,
) {
  const parts = [
    'Listen to the normalized audio carefully and produce the most accurate verbatim transcript possible.',
    'The speaker is primarily Cambodian Khmer and may naturally code-switch into English.',
    'Do not create caption chunks and do not invent timestamps.',
  ];

  const variant = guidance?.variant || 'standard';
  if (variant === 'alternative') {
    parts.push('This is an independent second listen. Do not merely copy the previous proposal. Re-check ambiguous names, acronyms, numbers, and code-switched English directly against the audio.');
  } else if (variant === 'acoustic') {
    parts.push('Prioritize the acoustic evidence over familiarity. Be conservative: preserve unfamiliar syllables and exact numbers instead of replacing them with a famous or likely term.');
  } else if (variant === 'contextual') {
    parts.push('Use the whole clip and supplied topic context to resolve ambiguous proper nouns, while remaining verbatim and acoustically plausible.');
  }

  if (context?.description?.trim()) {
    parts.push(`\nVIDEO / TOPIC CONTEXT (use only to resolve ambiguous speech; do not add facts):\n${context.description.trim()}`);
  }
  if (entries.length) {
    const rows = entries.map((entry, i) => {
      const aliases = entry.aliases.length ? ` | possible spoken/transcribed aliases: ${entry.aliases.join(' ; ')}` : '';
      return `${i + 1}. CANONICAL: ${entry.canonical}${aliases}`;
    });
    parts.push(`\nPROTECTED VOCABULARY:\n${rows.join('\n')}\nIf the audio plausibly contains one of these terms, use the CANONICAL form exactly. Do not replace it with a different brand/model/name.`);
  }

  const hint = guidance?.accuracyHint?.trim();
  if (hint) {
    parts.push(`\nUSER ACCURACY HINT (high-value evidence; use only when acoustically plausible):\n${hint}`);
  }

  const baseline = guidance?.acceptedBaselineText?.trim();
  if (baseline) {
    parts.push(`\nUSER-ACCEPTED BASELINE — PASS ${Math.max(1, guidance?.passNumber || 1)}:\n${baseline}\nThe user has confirmed that this take contains useful/correct wording. Preserve its exact names, versions, Latin-script entities, and confirmed Khmer wording unless the audio clearly contradicts them. Improve only genuinely uncertain or unsupported parts. Do not regress confirmed terms.`);
  }

  const previous = guidance?.previousProposalText?.trim();
  if (previous && previous !== baseline) {
    parts.push(`\nPREVIOUS MACHINE PROPOSAL (not user-confirmed):\n${previous}\nUse it only as comparison evidence. Do not repeat it blindly; correct it when the audio or user hint supports a better reading.`);
  }

  return parts.join('\n');
}

type HeaderLike = { get?: (name: string) => string | null } | Record<string, unknown>;
type ErrorShape = {
  code?: unknown;
  status?: number;
  statusCode?: number;
  headers?: HeaderLike;
  body?: string;
  rawResponse?: { status?: number; headers?: HeaderLike };
  error?: { code?: unknown; httpMeta?: { response?: { status?: number; headers?: HeaderLike } }; error?: { code?: unknown; message?: string } };
  cause?: ErrorShape;
  message?: string;
};

export interface GeminiTranscript {
  language: string;
  fullText: string;
  /** Pre-deterministic-alias transcript; useful as a KFA acoustic alignment target. */
  alignmentText: string;
  textModel: string;
  fallbackUsed: boolean;
  attempts: number;
  nativeVocabularyBias: boolean;
  contextMode: 'full' | 'vocabulary-only' | 'audio-only';
  /** Soft recognition hints extracted from the free-form Accuracy description and actually sent to Transcribe. */
  descriptionHintsUsed: number;
  vocabularyTerms: string[];
}

interface PreparedGeminiAudio {
  ai: GoogleGenAI;
  uploaded: { uri: string; mimeType: string };
}

const uploadCacheTtlMs = 30 * 60 * 1000;
const maxPreparedUploads = 16;
const preparedUploads = new Map<string, { expiresAt: number; promise: Promise<PreparedGeminiAudio> }>();

export class GeminiUnavailableError extends Error {
  readonly statusCode = 503;
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'GeminiUnavailableError';
  }
}

export class GeminiLanguageMismatchError extends Error {
  readonly statusCode = 502;
  constructor(message: string) {
    super(message);
    this.name = 'GeminiLanguageMismatchError';
  }
}

class GeminiGuidanceUnsupportedError extends Error {
  constructor(readonly model: string) {
    super(`${model} is transcription-only and cannot run this context-aware review pass. Choose a general Gemini model for Primary/Fallback in Settings.`);
    this.name = 'GeminiGuidanceUnsupportedError';
  }
}

function errorShape(error: unknown): ErrorShape {
  return (error && typeof error === 'object' ? error : {}) as ErrorShape;
}

function statusFromError(error: unknown): number | undefined {
  const e = errorShape(error);
  return e.status ?? e.statusCode ?? e.rawResponse?.status ?? e.error?.httpMeta?.response?.status ?? e.cause?.status ?? e.cause?.statusCode ?? e.cause?.rawResponse?.status;
}

function deepErrorText(error: unknown) {
  const e = errorShape(error);
  return [e.message, e.body, e.cause?.body, e.error?.error?.message]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function headerValue(headers: HeaderLike | undefined, name: string): string | null {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && value != null) return String(value);
  }
  return null;
}

function retryAfterMs(error: unknown): number | null {
  const e = errorShape(error);
  const candidates = [e.headers, e.rawResponse?.headers, e.error?.httpMeta?.response?.headers, e.cause?.headers, e.cause?.rawResponse?.headers];
  let raw: string | null = null;
  for (const headers of candidates) {
    raw = headerValue(headers, 'retry-after');
    if (raw) break;
  }
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : null;
}

function transientGeminiError(error: unknown): boolean {
  if (error instanceof GeminiIncompleteError) return false;
  const status = statusFromError(error);
  // A provider's explicit 4xx is authoritative even if its diagnostic text
  // happens to include words such as "temporarily unavailable".
  if (status != null) return status === 408 || status === 429 || (status >= 500 && status <= 599);
  return /high demand|temporar|unavailable|resource[_ ]?exhausted|timeout|timed out|overload|try again|connection|network|fetch failed/.test(deepErrorText(error));
}

function longRequestTimeout(error: unknown) {
  return error instanceof GeminiRequestTimeoutError || statusFromError(error) === 504;
}

function rateLimitedGeminiError(error: unknown) {
  return statusFromError(error) === 429;
}

export function geminiRetryDelayMs(error: unknown, attempt: number, jitterMs = 0): number | null {
  const serverDelay = retryAfterMs(error);
  // Never shorten Google's requested delay and retry early. A delay beyond
  // the local retry budget stops this model; an independent fallback may run.
  if (serverDelay != null && serverDelay > config.geminiRetryMaxMs) return null;
  const exponent = Math.max(0, attempt - 1);
  const exponential = Math.min(config.geminiRetryMaxMs, config.geminiRetryBaseMs * 2 ** exponent);
  return Math.min(config.geminiRetryMaxMs, Math.max(exponential, serverDelay ?? 0) + Math.max(0, jitterMs));
}

export function transcriptionRescueEligible(error: unknown) {
  const status = statusFromError(error);
  if (error instanceof GeminiRequestTimeoutError) return true;
  if (status === 408 || status === 429 || (status != null && status >= 500 && status <= 599)) return true;
  return status == null && /temporar|unavailable|timeout|timed out|overload|connection|network|fetch failed/.test(deepErrorText(error));
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

type InteractionResult = { outputText: string; nativeVocabularyBias: boolean };

class GeminiIncompleteError extends Error {
  constructor() {
    super('Gemini returned an incomplete transcription. Use Resume in Activity to try again.');
  }
}

function completedOutput(interaction: { status?: string; output_text?: string | null }) {
  if (interaction.status && interaction.status !== 'completed') throw new GeminiIncompleteError();
  return interaction.output_text?.trim() || '';
}

export async function makePromptOnlyInteraction(
  ai: GoogleGenAI,
  model: string,
  uploaded: { uri: string; mimeType: string },
  prompt: string,
): Promise<InteractionResult> {
  const generationConfig = geminiTranscriptionGenerationConfig(model);
  return withGeminiRequestTimeout(config.geminiRequestTimeoutMs, async (signal) => {
    const interaction = await ai.interactions.create({
      model,
      store: false,
      system_instruction: systemInstruction,
      input: [
        { type: 'text', text: prompt },
        { type: 'audio', uri: uploaded.uri, mime_type: uploaded.mimeType },
      ],
      response_format: { type: 'text', mime_type: 'application/json', schema },
      ...(generationConfig ? { generation_config: generationConfig } : {}),
    } as never, {
      // Interactions SDK 2.22 retries transient failures four times by default.
      // Studio already owns the retry/backoff + model-fallback policy, so nested
      // SDK retries make one visible attempt fan out into several hidden requests.
      maxRetries: 0,
      // Tie the SDK transport to Studio's request deadline so a timed-out call
      // cannot continue retrying in the background while the next attempt starts.
      fetchOptions: { signal },
    });
    return { outputText: completedOutput(interaction), nativeVocabularyBias: false };
  });
}

export async function makeTranscriptionRescueInteraction(
  ai: GoogleGenAI,
  model: string,
  uploaded: { uri: string; mimeType: string },
  hints: string[],
  languageCodes: string[] = [],
): Promise<InteractionResult> {
  const customVocabulary = config.geminiNativeVocabularyBias ? hints.slice(0, 100) : [];
  return withGeminiRequestTimeout(config.geminiRequestTimeoutMs, async (signal) => {
    const interaction = await ai.interactions.create({
      model,
      store: false,
      input: [
        { type: 'audio', uri: uploaded.uri, mime_type: uploaded.mimeType },
      ],
      generation_config: {
        transcription_config: {
          language_codes: languageCodes,
          mode: { type: 'verbatim' },
          ...(customVocabulary.length ? { custom_vocabulary: customVocabulary } : {}),
        },
      },
    } as never, {
      maxRetries: 0,
      fetchOptions: { signal },
    });
    const outputText = completedOutput(interaction);
    if (!outputText) throw new Error(`Gemini ${model} returned an empty transcription.`);
    return { outputText, nativeVocabularyBias: customVocabulary.length > 0 };
  });
}

export function inferTranscriptLanguageFromText(text: string) {
  let khmer = 0;
  let latin = 0;
  for (const char of text) {
    if (/\p{Script=Khmer}/u.test(char)) khmer += 1;
    else if (/\p{Script=Latin}/u.test(char)) latin += 1;
  }
  if (khmer > 0) return 'km-KH';
  if (latin > 0) return 'en-US';
  return 'und';
}

export function implausibleEnglishOnlyKhmerRescue(
  text: string,
  expectedLanguage = config.localWhisperLanguage,
) {
  return khmerTranscriptScriptIssue(text, [], expectedLanguage) === 'english-only';
}

export type KhmerTranscriptScriptIssue = 'english-only' | 'thai-lao-contamination';

function withoutExplicitThaiLaoTerms(text: string, entries: VocabularyEntry[]) {
  let candidate = text;
  for (const entry of entries) {
    for (const term of [entry.canonical, ...entry.aliases]) {
      if (!/[\p{Script=Thai}\p{Script=Lao}]/u.test(term)) continue;
      candidate = candidate.split(term).join(' ');
    }
  }
  return candidate;
}

export function khmerTranscriptScriptIssue(
  text: string,
  entries: VocabularyEntry[] = [],
  expectedLanguage = config.localWhisperLanguage,
): KhmerTranscriptScriptIssue | null {
  if (!/^km(?:-|$)/i.test(expectedLanguage.trim())) return null;
  const candidate = withoutExplicitThaiLaoTerms(text, entries);
  let letters = 0;
  let khmer = 0;
  let latin = 0;
  let thai = 0;
  let lao = 0;
  for (const char of candidate) {
    if (!/\p{L}/u.test(char)) continue;
    letters += 1;
    if (/\p{Script=Khmer}/u.test(char)) khmer += 1;
    else if (/\p{Script=Latin}/u.test(char)) latin += 1;
    else if (/\p{Script=Thai}/u.test(char)) thai += 1;
    else if (/\p{Script=Lao}/u.test(char)) lao += 1;
  }
  if (thai > 0 || lao > 0) return 'thai-lao-contamination';
  if (letters > 0 && khmer === 0 && latin / letters >= 0.9) return 'english-only';
  return null;
}

function retryFailureLabel(error: unknown) {
  if (error instanceof GeminiRequestTimeoutError) {
    return `local request timeout after ${Math.round(error.timeoutMs / 1000)}s`;
  }
  const status = statusFromError(error);
  return status ? `HTTP ${status}` : 'transient error';
}

export async function createInteractionWithRetry(
  ai: GoogleGenAI,
  model: string,
  uploaded: { uri: string; mimeType: string },
  prompt: string,
  beforeAttempt?: () => void,
): Promise<{ outputText: string; attempts: number; nativeVocabularyBias: boolean }> {
  let lastError: unknown;
  const maxAttempts = config.geminiMaxRetries + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    beforeAttempt?.();
    try {
      console.log(`[Gemini] ${model}: context-aware transcription attempt ${attempt}/${maxAttempts}`);
      const interaction = await makePromptOnlyInteraction(ai, model, uploaded, prompt);
      return { outputText: interaction.outputText, attempts: attempt, nativeVocabularyBias: false };
    } catch (error) {
      lastError = error;
      if (!transientGeminiError(error) || attempt >= maxAttempts) throw error;
      // A 504 (or Studio's own per-request deadline) already consumed the long
      // request budget. A 429 often carries a long Retry-After and is usually a
      // capacity/quota signal rather than a request-quality problem. Other
      // transient responses retain the configured retries and provider delay;
      // a delay beyond the retry budget stops this model without retrying early.
      if (longRequestTimeout(error) || rateLimitedGeminiError(error)) throw error;
      const delayMs = geminiRetryDelayMs(error, attempt, Math.floor(Math.random() * 751));
      if (delayMs == null) throw error;
      console.warn(`[Gemini] ${model}: ${retryFailureLabel(error)}. Retrying automatically in ${(delayMs / 1000).toFixed(1)}s...`);
      await sleep(delayMs);
    }
  }
  throw lastError;
}

function parseTranscript(outputText: string, model: string): Pick<TranscriptResult, 'language' | 'fullText'> {
  let parsed: { language?: string; fullText?: string };
  try {
    const cleaned = (outputText || '{}').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    parsed = JSON.parse(cleaned) as { language?: string; fullText?: string };
  } catch (error) {
    throw new Error(`Gemini ${model} returned malformed transcript JSON.`, { cause: error });
  }
  const fullText = parsed.fullText?.trim();
  if (!fullText) throw new Error(`Gemini ${model} returned an empty transcript.`);
  return { language: parsed.language || 'km-KH', fullText };
}

export async function runModel(
  ai: GoogleGenAI,
  model: string,
  uploaded: { uri: string; mimeType: string },
  prompt: string,
  entries: VocabularyEntry[],
  guidance?: GeminiTranscriptionGuidance,
  descriptionHints: string[] = [],
  beforeAttempt?: () => void,
) {
  if (dedicatedTranscriptionModel(model)) {
    if (guidance) throw new GeminiGuidanceUnsupportedError(model);
    beforeAttempt?.();
    return runTranscriptionModel(ai, model, uploaded, entries, descriptionHints, false);
  }
  const result = await createInteractionWithRetry(ai, model, uploaded, prompt, beforeAttempt);
  const transcript = parseTranscript(result.outputText, model);
  return { transcript, attempts: result.attempts, nativeVocabularyBias: result.nativeVocabularyBias, contextMode: 'full' as const, descriptionHintsUsed: 0 };
}

export function buildTranscriptionRecognitionHints(
  entries: VocabularyEntry[],
  descriptionHints: string[],
  limit = 100,
) {
  const hints: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const term = value.trim();
    const key = term.toLocaleLowerCase('en');
    if (!term || seen.has(key) || hints.length >= limit) return false;
    seen.add(key);
    hints.push(term);
    return true;
  };

  // Explicit protected vocabulary is the user's strongest instruction. Every
  // canonical and user-authored alias owns the hint budget before softer terms
  // extracted automatically from the free-form Accuracy description.
  for (const entry of entries) add(entry.canonical);
  for (const entry of entries) for (const alias of entry.aliases) add(alias);
  let descriptionHintsUsed = 0;
  for (const hint of descriptionHints) {
    if (add(hint)) descriptionHintsUsed += 1;
  }
  return { hints, descriptionHintsUsed };
}

async function runTranscriptionModel(
  ai: GoogleGenAI,
  model: string,
  uploaded: { uri: string; mimeType: string },
  entries: VocabularyEntry[],
  descriptionHints: string[],
  announceRescue: boolean,
  languageCodes: string[] = [],
) {
  const recognition = buildTranscriptionRecognitionHints(entries, descriptionHints);
  if (announceRescue) console.warn('[Gemini] Context-aware models are unavailable. Trying one transcription-only compatibility pass.');
  const result = await makeTranscriptionRescueInteraction(ai, model, uploaded, recognition.hints, languageCodes);
  return {
    transcript: {
      language: inferTranscriptLanguageFromText(result.outputText),
      fullText: result.outputText,
    } satisfies Pick<TranscriptResult, 'language' | 'fullText'>,
    attempts: 1,
    nativeVocabularyBias: result.nativeVocabularyBias,
    contextMode: result.nativeVocabularyBias ? 'vocabulary-only' as const : 'audio-only' as const,
    descriptionHintsUsed: result.nativeVocabularyBias ? recognition.descriptionHintsUsed : 0,
  };
}

async function runTranscriptionRescue(
  ai: GoogleGenAI,
  model: string,
  uploaded: { uri: string; mimeType: string },
  entries: VocabularyEntry[],
  descriptionHints: string[],
) {
  const languageCodes = /^km(?:-|$)/i.test(config.localWhisperLanguage.trim()) ? ['km-KH'] : [];
  return runTranscriptionModel(ai, model, uploaded, entries, descriptionHints, false, languageCodes);
}

function unavailableMessage(error: unknown, triedCompatibility: boolean) {
  const status = statusFromError(error);
  if (status === 429) {
    return triedCompatibility
      ? 'Google is rate-limiting this Gemini key/project. Studio tried the configured context-aware models and one compatibility transcription pass. Your video and project are safe; use Resume in Activity when capacity returns.'
      : 'Google is rate-limiting this Gemini key/project. Studio stopped instead of waiting through repeated Retry-After delays. Your video and project are safe; use Resume in Activity when capacity returns.';
  }
  let reason = 'Studio could not complete the request to Gemini.';
  if (error instanceof GeminiRequestTimeoutError) {
    reason = 'Studio stopped waiting for Gemini after the request timed out.';
  } else if (status === 503) {
    reason = 'Gemini is temporarily unavailable (HTTP 503).';
  } else if (status === 408 || status === 504) {
    reason = `The Gemini request timed out (HTTP ${status}).`;
  } else if (typeof status === 'number' && Number.isInteger(status) && status >= 500 && status <= 599) {
    reason = `The Gemini request failed with a server error (HTTP ${status}).`;
  }
  const compatibility = triedCompatibility
    ? ' Studio also tried a compatibility transcription pass.'
    : '';
  return `${reason}${compatibility} Your video and project are safe. Use Resume in Activity to try again.`;
}

function contentBlockedGeminiError(error: unknown) {
  const hasBlockedCode = (value: ErrorShape) => value.code === 'content_blocked'
    || value.error?.code === 'content_blocked'
    || value.error?.error?.code === 'content_blocked';
  // SDK wrappers retain the structured provider error in .error, .body or
  // .cause. Never infer a safety block from free-form text that can echo a prompt.
  let current = errorShape(error);
  for (let depth = 0; depth < 4; depth += 1) {
    if (hasBlockedCode(current)) return true;
    if (typeof current.body === 'string' && current.body.length <= 16_384) {
      try {
        if (hasBlockedCode(errorShape(JSON.parse(current.body)))) return true;
      } catch {
        // An unrecognized provider body keeps the neutral rejection message.
      }
    }
    if (!current.cause) break;
    current = errorShape(current.cause);
  }
  return false;
}

function safeTerminalGeminiError(error: unknown, triedCompatibility = false): Error {
  if (error instanceof GeminiIncompleteError || error instanceof GeminiUnavailableError || error instanceof GeminiLanguageMismatchError || error instanceof GeminiGuidanceUnsupportedError) {
    return error;
  }
  if (transientGeminiError(error)) return new GeminiUnavailableError(unavailableMessage(error, triedCompatibility), error);
  const status = statusFromError(error);
  // Job failures display error.message in Activity; never return the SDK's
  // provider body, which may contain user-owned request context.
  if (status === 400 || status === 422) {
    return new Error(contentBlockedGeminiError(error)
      ? "Google's safety filters blocked this transcription request. Your project is unchanged."
      : 'Google rejected the Gemini transcription request. Studio could not identify the rejection reason. Your project is unchanged.', { cause: error });
  }
  if (status === 401 || status === 403) {
    return new Error('Google rejected access for this Gemini key or project. Check your API key and permissions in Settings → AI connection.', { cause: error });
  }
  if (status === 404) {
    return new Error('The selected Gemini model is unavailable to this key or project. Choose another model in Settings → AI connection.', { cause: error });
  }
  if (status != null && status >= 400) {
    return new Error('Google could not process the Gemini request. Check Settings → AI connection and try again.', { cause: error });
  }
  return new Error('The transcription request could not be completed. Your project is safe; use Resume in Activity to try again.', { cause: error });
}

export async function runGeminiModelChain(
  ai: GoogleGenAI,
  uploaded: { uri: string; mimeType: string },
  prompt: string,
  entries: VocabularyEntry[],
  guidance: GeminiTranscriptionGuidance | undefined,
  llm: Pick<ResolvedGeminiSettings, 'model' | 'fallbackModel'>,
  descriptionHints: string[] = [],
  checkCancelled?: () => void,
): Promise<GeminiTranscript> {
  llm = {
    model: canonicalGeminiModel(llm.model),
    fallbackModel: canonicalGeminiModel(llm.fallbackModel),
  };
  let attempts = 0;
  const beforeAttempt = () => {
    checkCancelled?.();
    attempts += 1;
  };
  const finish = (
    raw: Pick<TranscriptResult, 'language' | 'fullText'>,
    model: string,
    fallbackUsed: boolean,
    nativeVocabularyBias: boolean,
    contextMode: GeminiTranscript['contextMode'] = 'full',
    descriptionHintsUsed = 0,
    allowEnglishOnlyDedicatedModel = false,
  ): GeminiTranscript => {
    const alignmentText = raw.fullText;
    const scriptIssue = khmerTranscriptScriptIssue(raw.fullText, entries);
    if (scriptIssue === 'thai-lao-contamination') {
      throw new GeminiLanguageMismatchError(
        'AI transcription produced unexpected Thai/Lao script for this Khmer-first clip, so Studio rejected it before saving captions. Your project is unchanged. Use Resume in Activity to try again.',
      );
    }
    const shortRange = guidance?.rangeDurationMs != null && guidance.rangeDurationMs > 0 && guidance.rangeDurationMs <= 15_000;
    if (scriptIssue === 'english-only' && !allowEnglishOnlyDedicatedModel && !shortRange) {
      throw new GeminiLanguageMismatchError(
        'AI transcription returned English-only text for this Khmer-first clip, so Studio rejected it before saving captions. Your project is unchanged. Use Resume in Activity to try again.',
      );
    }
    const canonicalized = canonicalizeVocabularyAliases(raw.fullText, entries);
    if (canonicalized.replacements) console.log(`[Gemini] Applied ${canonicalized.replacements} user-owned vocabulary alias replacement(s) after transcription.`);
    return {
      language: raw.language,
      fullText: canonicalized.text,
      alignmentText,
      textModel: model,
      fallbackUsed,
      attempts,
      nativeVocabularyBias,
      contextMode,
      descriptionHintsUsed,
      vocabularyTerms: entries.map((entry) => entry.canonical),
    };
  };

  const rescueModel = config.geminiTranscriptionRescueEnabled
    ? config.geminiTranscriptionRescueModel.trim()
    : '';
  const runCompatibilityRescue = async (sourceModel: string, sourceError: unknown) => {
    console.warn(`[Gemini] ${sourceModel}: ${retryFailureLabel(sourceError)}. Trying one transcription-only compatibility pass.`);
    try {
      beforeAttempt();
      const rescue = await runTranscriptionRescue(ai, rescueModel, uploaded, entries, descriptionHints);
      const value = finish(
        rescue.transcript,
        rescueModel,
        true,
        rescue.nativeVocabularyBias,
        rescue.contextMode,
        rescue.descriptionHintsUsed,
        false,
      );
      console.warn(`[Gemini] Compatibility transcription succeeded. ${rescue.descriptionHintsUsed ? `${rescue.descriptionHintsUsed} Accuracy-context recognition hint(s) were applied; ` : ''}full topic semantics were not available to Transcribe.`);
      return value;
    } catch (rescueError) {
      checkCancelled?.();
      if (rescueError instanceof GeminiLanguageMismatchError) throw rescueError;
      throw safeTerminalGeminiError(rescueError, true);
    }
  };

  try {
    const primary = await runModel(ai, llm.model, uploaded, prompt, entries, guidance, descriptionHints, beforeAttempt);
    return finish(
      primary.transcript,
      llm.model,
      false,
      primary.nativeVocabularyBias,
      primary.contextMode,
      primary.descriptionHintsUsed,
      dedicatedTranscriptionModel(llm.model),
    );
  } catch (primaryError) {
    checkCancelled?.();
    if (primaryError instanceof GeminiLanguageMismatchError) throw primaryError;
    const fallback = llm.fallbackModel.trim();
    const primaryCanFailOver = transientGeminiError(primaryError) || primaryError instanceof GeminiGuidanceUnsupportedError;
    if (!fallback || canonicalGeminiModel(fallback) === canonicalGeminiModel(llm.model) || !primaryCanFailOver) {
      throw safeTerminalGeminiError(primaryError);
    }
    console.warn(`[Gemini] ${llm.model}: ${retryFailureLabel(primaryError)}. Trying configured fallback ${fallback}.`);
    try {
      const secondary = await runModel(ai, fallback, uploaded, prompt, entries, guidance, descriptionHints, beforeAttempt);
      return finish(
        secondary.transcript,
        fallback,
        true,
        secondary.nativeVocabularyBias,
        secondary.contextMode,
        secondary.descriptionHintsUsed,
        dedicatedTranscriptionModel(fallback),
      );
    } catch (fallbackError) {
      checkCancelled?.();
      if (fallbackError instanceof GeminiLanguageMismatchError) throw fallbackError;
      const canRescue = !guidance
        && Boolean(rescueModel)
        && canonicalGeminiModel(rescueModel) !== canonicalGeminiModel(llm.model)
        && canonicalGeminiModel(rescueModel) !== canonicalGeminiModel(fallback)
        && transcriptionRescueEligible(fallbackError);
      if (canRescue) return runCompatibilityRescue(fallback, fallbackError);
      throw safeTerminalGeminiError(fallbackError);
    }
  }
}

function immutableAudioIdentity(audioPath: string, stat: Awaited<ReturnType<typeof fs.stat>>) {
  const inode = Number(stat.ino || 0);
  const device = Number(stat.dev || 0);
  const mtime = Number(stat.mtimeMs).toFixed(3);
  return inode
    ? `inode:${device}:${inode}:${stat.size}:${mtime}`
    : `path:${audioPath}:${stat.size}:${mtime}`;
}

async function preparedGeminiAudio(audioPath: string, llm: ResolvedGeminiSettings): Promise<PreparedGeminiAudio> {
  if (!llm.apiKey) throw new Error('Gemini is not configured yet. Open Settings → AI connection and add your API key.');
  const stat = await fs.stat(audioPath);
  const keyFingerprint = crypto.createHash('sha256').update(llm.apiKey).digest('hex').slice(0, 16);
  const cacheKey = `${immutableAudioIdentity(audioPath, stat)}:${keyFingerprint}`;
  const now = Date.now();
  for (const [key, entry] of preparedUploads) {
    if (entry.expiresAt <= now) preparedUploads.delete(key);
  }
  const cached = preparedUploads.get(cacheKey);
  if (cached) return cached.promise;

  const promise = (async () => {
    const ai = new GoogleGenAI({
      apiKey: llm.apiKey,
      httpOptions: { timeout: config.geminiRequestTimeoutMs },
    });
    const uploadedFile = await withGeminiRequestTimeout(config.geminiRequestTimeoutMs, (signal) => ai.files.upload({
      file: audioPath,
      config: {
        mimeType: 'audio/wav',
        abortSignal: signal,
      },
    }));
    if (!uploadedFile.uri || !uploadedFile.mimeType) throw new Error('Gemini audio upload did not return a usable URI.');
    return {
      ai,
      uploaded: { uri: uploadedFile.uri, mimeType: uploadedFile.mimeType },
    };
  })();

  preparedUploads.set(cacheKey, { expiresAt: now + uploadCacheTtlMs, promise });
  while (preparedUploads.size > maxPreparedUploads) {
    const oldest = preparedUploads.keys().next().value as string | undefined;
    if (!oldest) break;
    preparedUploads.delete(oldest);
  }
  promise.catch(() => {
    if (preparedUploads.get(cacheKey)?.promise === promise) preparedUploads.delete(cacheKey);
  });
  return promise;
}

export async function geminiCheckpointSignature(
  audioPath: string,
  context: TranscriptionContext | undefined,
  guidance: GeminiTranscriptionGuidance | undefined,
  llm: Pick<ResolvedGeminiSettings, 'apiKey' | 'model' | 'fallbackModel'>,
) {
  const stat = await fs.stat(audioPath);
  const audioIdentity = immutableAudioIdentity(audioPath, stat);
  const keyFingerprint = crypto.createHash('sha256').update(llm.apiKey).digest('hex').slice(0, 16);
  return crypto.createHash('sha256').update(JSON.stringify({
    version: 'gemini-job-stage-v7',
    expectedLanguage: config.localWhisperLanguage,
    audioIdentity,
    context,
    guidance,
    primaryModel: llm.model,
    fallbackModel: llm.fallbackModel,
    primaryGenerationConfig: geminiTranscriptionGenerationConfig(llm.model),
    fallbackGenerationConfig: geminiTranscriptionGenerationConfig(llm.fallbackModel),
    transcriptionRescueEnabled: config.geminiTranscriptionRescueEnabled,
    transcriptionRescueModel: config.geminiTranscriptionRescueEnabled && llm.fallbackModel.trim()
      ? config.geminiTranscriptionRescueModel
      : '',
    keyFingerprint,
    nativeVocabularyBias: config.geminiNativeVocabularyBias,
  })).digest('hex').slice(0, 32);
}

function geminiCheckpointStage(guidance: GeminiTranscriptionGuidance | undefined) {
  return `gemini-${guidance?.variant || 'standard'}`;
}

export async function transcribeTextWithGemini(
  audioPath: string,
  context?: TranscriptionContext,
  guidance?: GeminiTranscriptionGuidance,
  settings?: ResolvedGeminiSettings,
  checkCancelled?: () => void,
): Promise<GeminiTranscript> {
  const llm = settings ?? await resolveGenerationSettings();
  if (!llm.apiKey) throw new Error('Gemini is not configured yet. Open Settings → AI connection and add your API key.');

  const run = currentProcessingRun();
  // Overlap transcript-independent local acoustic inference with the cloud listen.
  // The helper is fail-open; the later timing stage still retries normally if this
  // speculative preparation cannot be completed.
  if (run) void prepareTimingLocally(audioPath, run.projectId);

  const checkpointSignature = run
    ? await geminiCheckpointSignature(audioPath, context, guidance, llm)
    : '';
  const checkpointStage = geminiCheckpointStage(guidance);
  if (run) {
    const cached = await readRunCheckpoint<GeminiTranscript>(run.projectId, run.runKey, checkpointStage, checkpointSignature);
    if (cached) {
      console.log(`[Gemini] Resumed ${checkpointStage} from the current job checkpoint.`);
      return cached;
    }
  }

  checkCancelled?.();
  let prepared: PreparedGeminiAudio;
  try {
    prepared = await preparedGeminiAudio(audioPath, llm);
  } catch (error) {
    if (transientGeminiError(error)) {
      throw new GeminiUnavailableError(
        rateLimitedGeminiError(error)
          ? unavailableMessage(error, false)
          : 'Gemini did not respond in time while preparing the audio. Your video and project are safe; use Resume in Activity when the service recovers.',
        error,
      );
    }
    throw safeTerminalGeminiError(error);
  }
  const { ai, uploaded } = prepared;
  const entries = parseVocabulary(context?.vocabulary);
  const descriptionHints = contextRecognitionHints(context?.description);
  const prompt = buildPrompt(context, entries, guidance);

  const completed = await runGeminiModelChain(ai, uploaded, prompt, entries, guidance, llm, descriptionHints, checkCancelled);

  if (run) {
    await writeRunCheckpoint(run.projectId, run.runKey, checkpointStage, checkpointSignature, completed);
  }
  return completed;
}
