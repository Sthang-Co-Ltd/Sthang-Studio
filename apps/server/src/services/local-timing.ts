import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { config } from '../config.js';
import type { TimingResult, TimingWord } from './timing-types.js';
import { levenshteinSimilarity, normalizeForMatch, tokenizeText } from './tokenizer.js';
import { splitRange } from './alignment.js';
import { makeTempDirectory, toWindowsExtendedPath } from './temp-directory.js';

interface WorkerResult extends TimingResult {
  detectedLanguage?: string;
  languageProbability?: number;
}

interface WorkerResponse {
  id?: string;
  ok?: boolean;
  result?: unknown;
  error?: string;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface TimingCacheEnvelope {
  version: 1;
  createdAt: string;
  result: TimingResult;
}

export interface LocalTimingAlignOptions {
  allowWhisperFallback?: boolean;
}

export interface WindowClock {
  sampleCount: number;
  sampleRate: number;
  frameCount: number;
  sampleOrigin?: number;
}

export type WindowVariantName = 'full' | 'drop-far' | 'target' | 'target-wide';

export interface WindowVariant {
  name: WindowVariantName;
  startMs: number;
  endMs: number;
  lines: { owner: string; text: string; target: boolean }[];
}

export interface AlignWindowsRequest {
  budgets: { maxIds: number; maxCells: number; maxCellsTargetOnly: number };
  targets: { id: string; variants: WindowVariant[] }[];
  audioSource?: 'chunk';
}

export interface WindowWord {
  line: number;
  text: string;
  startFrame: number;
  endFrame: number;
  score: number;
  peak: number;
}

export interface WindowAttempt {
  variant: WindowVariantName;
  result: 'ok' | 'frames-short' | 'budget' | 'no-fit' | 'error';
  frames?: number;
  ids?: number;
}

export interface AlignWindowsResult {
  clock: WindowClock;
  targets: { id: string; attempts: WindowAttempt[]; words?: WindowWord[]; elapsedMs?: number; clock?: WindowClock }[];
}

export class LocalTimingUnavailableError extends Error {
  constructor() {
    super('Local Khmer timing is unavailable. Check the local timing setup.');
    this.name = 'LocalTimingUnavailableError';
  }
}

class LocalTimingWorkerTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalTimingWorkerTransportError';
  }
}

const workerRequestTimeoutMs = 10 * 60 * 1000;
// Normalized timing words are part of the deterministic cache contract. Bump this
// whenever cleanup semantics change so an older result cannot bypass new anchor
// provenance rules. Old files remain bounded by the existing cache trimmer.
const localTimingResultCacheVersion = 'local-timing-result-v4';
const maxTimingResultFiles = 256;
const maxTimingResultBytes = 64 * 1024 * 1024;
let workerProcess: ChildProcessWithoutNullStreams | null = null;
let workerStdoutBuffer = '';
let workerRequestCounter = 0;
const pendingRequests = new Map<string, PendingRequest>();
let workerQueue = Promise.resolve();

function privateTimingEnvironment() {
  // Set these before Python starts, including site/.pth initialization. ORT's
  // API-only opt-out can occur after a native initialization telemetry event.
  return {
    ...process.env,
    ORT_DISABLE_TELEMETRY: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
  };
}

function safeCacheNamespace(value: string | undefined) {
  const normalized = String(value || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  return normalized || '_shared';
}

function inferCacheNamespace(workDir: string, explicit?: string) {
  if (explicit) return safeCacheNamespace(explicit);
  const relativeCache = path.relative(config.cacheDir, workDir);
  if (relativeCache && !relativeCache.startsWith('..') && !path.isAbsolute(relativeCache)) {
    const first = relativeCache.split(path.sep)[0];
    if (first) return safeCacheNamespace(first);
  }
  const relativeWork = path.relative(config.workingDir, workDir);
  if (relativeWork && !relativeWork.startsWith('..') && !path.isAbsolute(relativeWork)) {
    const first = relativeWork.split(path.sep)[0];
    const marker = first.lastIndexOf('-proposal-');
    if (marker > 0) return safeCacheNamespace(first.slice(0, marker));
  }
  return '_shared';
}

function projectTimingCacheRoot(cacheNamespace?: string) {
  return path.join(config.cacheDir, safeCacheNamespace(cacheNamespace));
}

function emissionCacheDirFor(cacheNamespace?: string) {
  return path.join(projectTimingCacheRoot(cacheNamespace), 'timing-emissions');
}

function timingResultCacheDirFor(cacheNamespace?: string) {
  return path.join(projectTimingCacheRoot(cacheNamespace), 'timing-results');
}

function effectiveWhisperFallbackEnabled(options?: LocalTimingAlignOptions) {
  return config.localWhisperFallbackEnabled && options?.allowWhisperFallback !== false;
}

function alignmentOptions(alignOptions?: LocalTimingAlignOptions) {
  return {
    disableKfa: !config.localKfaEnabled,
    disableWhisperFallback: !effectiveWhisperFallbackEnabled(alignOptions),
    model: config.localWhisperModel,
    device: config.localWhisperDevice,
    computeType: config.localWhisperComputeType,
    language: config.localWhisperLanguage,
    beamSize: config.localWhisperBeamSize,
    vadMinSilenceMs: config.localWhisperVadMinSilenceMs,
  };
}

function timingOptions(cacheNamespace?: string, alignOptions?: LocalTimingAlignOptions) {
  return { ...alignmentOptions(alignOptions), emissionCacheDir: emissionCacheDirFor(cacheNamespace) };
}

export function localTimingCacheSettings(alignOptions?: LocalTimingAlignOptions) {
  return { version: localTimingResultCacheVersion, ...alignmentOptions(alignOptions) };
}

export function canReuseLocalTimingResult(result: TimingResult, alignOptions?: LocalTimingAlignOptions) {
  return config.localKfaEnabled ? result.engine === 'kfa-local'
    : effectiveWhisperFallbackEnabled(alignOptions) && result.engine === 'faster-whisper-local';
}

async function audioIdentity(wavPath: string) {
  const stat = await fs.stat(wavPath, { bigint: true });
  const file = stat.ino ? `inode:${stat.dev}:${stat.ino}` : `path:${path.resolve(wavPath)}`;
  return `${file}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function timingCachePath(wavPath: string, transcript: string, cacheNamespace?: string, alignOptions?: LocalTimingAlignOptions) {
  const identity = await audioIdentity(wavPath);
  const signature = crypto.createHash('sha256').update(JSON.stringify({
    settings: localTimingCacheSettings(alignOptions),
    identity,
    transcript,
  })).digest('hex').slice(0, 32);
  return path.join(timingResultCacheDirFor(cacheNamespace), `${signature}.json`);
}

async function trimTimingResultCache(directory: string, keepPath: string) {
  try {
    const names = (await fs.readdir(directory)).filter((name) => name.endsWith('.json'));
    const entries = (await Promise.all(names.map(async (name) => {
      const filePath = path.join(directory, name);
      try {
        const stat = await fs.stat(filePath);
        return { filePath, size: stat.size, mtimeMs: stat.mtimeMs };
      } catch {
        return null;
      }
    }))).filter((entry): entry is { filePath: string; size: number; mtimeMs: number } => Boolean(entry));
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let keptFiles = 0;
    let keptBytes = 0;
    for (const entry of entries) {
      const isCurrent = entry.filePath === keepPath;
      const fits = keptFiles < maxTimingResultFiles && keptBytes + entry.size <= maxTimingResultBytes;
      if (isCurrent || fits) {
        keptFiles += 1;
        keptBytes += entry.size;
      } else {
        await fs.rm(entry.filePath, { force: true });
      }
    }
  } catch {
    // Timing-result caching is optional and must never block caption generation.
  }
}

async function readTimingResultCache(cachePath: string) {
  try {
    const parsed = JSON.parse(await fs.readFile(cachePath, 'utf8')) as TimingCacheEnvelope;
    if (parsed?.version !== 1 || !parsed.result?.words?.length) return null;
    const now = new Date();
    await fs.utimes(cachePath, now, now).catch(() => {});
    return parsed.result;
  } catch {
    return null;
  }
}

async function writeTimingResultCache(cachePath: string, result: TimingResult) {
  const temp = `${cachePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    const envelope: TimingCacheEnvelope = {
      version: 1,
      createdAt: new Date().toISOString(),
      result,
    };
    await fs.writeFile(temp, JSON.stringify(envelope), 'utf8');
    await fs.rename(temp, cachePath);
    await trimTimingResultCache(path.dirname(cachePath), cachePath);
  } catch (error) {
    console.warn(`[local timing] Could not persist timing-result cache: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

function rejectPendingTransport(message: string) {
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timer);
    pending.reject(new LocalTimingWorkerTransportError(message));
    pendingRequests.delete(id);
  }
}

function resetWorker(child: ChildProcessWithoutNullStreams, message: string) {
  if (workerProcess !== child) return;
  workerProcess = null;
  workerStdoutBuffer = '';
  rejectPendingTransport(message);
}

function handleWorkerLine(child: ChildProcessWithoutNullStreams, line: string) {
  let response: WorkerResponse;
  try {
    response = JSON.parse(line) as WorkerResponse;
  } catch {
    child.kill();
    resetWorker(child, `Persistent local timing worker returned malformed protocol output: ${line.slice(0, 200)}`);
    return;
  }
  if (!response.id) {
    child.kill();
    resetWorker(child, 'Persistent local timing worker returned a response without a request id.');
    return;
  }
  const pending = pendingRequests.get(response.id);
  if (!pending) return;
  pendingRequests.delete(response.id);
  clearTimeout(pending.timer);
  if (response.ok) pending.resolve(response.result);
  else pending.reject(new Error(response.error || 'Persistent local timing worker failed.'));
}

function ensureWorker() {
  if (workerProcess && !workerProcess.killed) return workerProcess;
  const child = spawn(config.localTimingPython, ['-I', '-B', config.localTimingWorker, '--server'], {
    shell: false,
    windowsHide: true,
    env: privateTimingEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
  workerProcess = child;
  workerStdoutBuffer = '';
  child.stdin.on('error', () => {
    child.kill();
    resetWorker(child, 'Could not send work to persistent local timing worker.');
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (workerProcess !== child) return;
    workerStdoutBuffer += chunk;
    while (true) {
      const newline = workerStdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = workerStdoutBuffer.slice(0, newline).trim();
      workerStdoutBuffer = workerStdoutBuffer.slice(newline + 1);
      if (line) handleWorkerLine(child, line);
    }
  });
  child.stderr.on('data', (text: string) => process.stderr.write(`[local timing] ${text}`));
  child.on('error', (error) => resetWorker(child, `Persistent local timing worker could not start (${config.localTimingPython}). ${error.message}`));
  child.on('close', (code) => resetWorker(child, `Persistent local timing worker stopped unexpectedly (exit ${code ?? 'unknown'}).`));
  return child;
}

function requestWorker(
  action: 'warm' | 'prepare' | 'align' | 'align-windows' | 'invalidate-window-audio',
  payload: Record<string, unknown> = {},
  cacheNamespace?: string,
  alignOptions?: LocalTimingAlignOptions,
) {
  // Python serves one request at a time. Only the request actually sent to
  // that worker spends its execution timeout, including after a transport reset.
  const request = workerQueue.then(() => dispatchWorkerRequest(action, payload, cacheNamespace, alignOptions));
  workerQueue = request.then(() => {}, () => {});
  return request;
}

function dispatchWorkerRequest(action: string, payload: Record<string, unknown>, cacheNamespace?: string, alignOptions?: LocalTimingAlignOptions) {
  const child = ensureWorker();
  const id = `${process.pid}-${Date.now()}-${++workerRequestCounter}`;
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = pendingRequests.get(id);
      if (!pending) return;
      pendingRequests.delete(id);
      child.kill();
      pending.reject(new LocalTimingWorkerTransportError(`Persistent local timing worker timed out during ${action}.`));
      resetWorker(child, `Persistent local timing worker timed out during ${action}.`);
    }, workerRequestTimeoutMs);
    pendingRequests.set(id, { resolve, reject, timer });
    try {
      child.stdin.write(`${JSON.stringify({ id, action, ...payload, options: timingOptions(cacheNamespace, alignOptions) })}\n`);
    } catch (error) {
      clearTimeout(timer);
      pendingRequests.delete(id);
      child.kill();
      resetWorker(child, `Could not send work to persistent local timing worker. ${error instanceof Error ? error.message : String(error)}`);
      reject(new LocalTimingWorkerTransportError(error instanceof Error ? error.message : String(error)));
    }
  });
}

function runOneShot(command: string, args: string[], label: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, env: privateTimingEnvironment() });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${label} timed out.`));
    }, workerRequestTimeoutMs);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += String(d); });
    child.stderr?.on('data', (d) => {
      const text = String(d);
      stderr += text;
      process.stderr.write(`[local timing] ${text}`);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`${label} could not start (${command}). ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${label} failed (exit ${code}). ${stderr.trim() || stdout.trim()}`));
    });
  });
}

/**
 * A timing engine can emit one orthographic span that Intl.Segmenter considers
 * multiple Khmer display tokens. Interpolation is permitted only inside that trusted
 * word time range—not across a Gemini paragraph.
 */
function splitTimingWord(word: TimingWord): TimingWord[] {
  const tokens = tokenizeText(word.text);
  if (tokens.length <= 1) return [{ ...word, text: tokens[0]?.text || word.text.trim() }];
  const lengths = tokens.map((t) => Math.max(1, [...t.normalized].length));
  const ranges = splitRange(word.startMs, word.endMs, lengths);
  return tokens.map((token, i) => ({
    ...ranges[i], text: token.text, confidence: word.confidence, derived: true,
  }));
}

function areDuplicate(a: TimingWord, b: TimingWord, exactOnly = false) {
  const overlap = Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));
  const shorter = Math.max(1, Math.min(a.endMs - a.startMs, b.endMs - b.startMs));
  if (overlap / shorter < 0.6) return false;
  const na = normalizeForMatch(a.text);
  const nb = normalizeForMatch(b.text);
  if (!na || !nb) return false;
  // Direct KFA words are independently measured orthographic anchors. Two
  // near-spelled words may genuinely be different lexical units; fuzzy removal
  // would discard actual acoustic evidence. Retain the historical tolerance for
  // Whisper ASR duplicate cleanup, but require exact normalized text for KFA.
  return na === nb || (!exactOnly && levenshteinSimilarity(na, nb) >= 0.82);
}

export function normalizeLocalTimingWords(
  words: TimingWord[],
  context: Pick<TimingResult, 'engine' | 'directAlignment'>,
) {
  // KFA has already force-aligned this exact orthographic span against acoustic
  // evidence. Keep that measured boundary intact even when Intl.Segmenter would
  // divide its display text. If Gemini genuinely has several display tokens for
  // the span, alignment.ts will match one KFA word to several Gemini tokens and
  // mark the proportional subdivision stt-split. Whisper is different: its word
  // timestamp output remains normalized through the established display-token
  // splitting path because it did not directly align Gemini's exact transcript.
  const keepDirectKfaAnchors = context.engine === 'kfa-local' && context.directAlignment === true;
  const sorted = words
    .filter((w) => w.text?.trim() && Number.isFinite(w.startMs) && Number.isFinite(w.endMs) && w.endMs > w.startMs)
    .flatMap((word) => keepDirectKfaAnchors
      ? [{ ...word, text: word.text.trim() }]
      : splitTimingWord(word))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out: TimingWord[] = [];
  for (const word of sorted) {
    const last = out.at(-1);
    if (last && areDuplicate(last, word, keepDirectKfaAnchors)) {
      if ((word.confidence ?? 0) > (last.confidence ?? 0)) out[out.length - 1] = word;
      continue;
    }
    out.push(word);
  }
  return out;
}

function normalizedTimingResult(parsed: WorkerResult): TimingResult {
  const words = normalizeLocalTimingWords(parsed.words || [], parsed);
  if (!words.length) throw new Error('Local timing returned no usable word anchors.');
  return {
    transcript: parsed.transcript || words.map((w) => w.text).join(' '),
    words,
    engine: parsed.engine,
    provider: 'local',
    model: parsed.model,
    device: parsed.device,
    computeType: parsed.computeType,
    directAlignment: parsed.directAlignment,
    fallbackReason: parsed.fallbackReason,
  };
}

async function alignTimingOneShot(
  wavPath: string,
  workDir: string,
  geminiTranscript: string,
  cacheNamespace?: string,
  alignOptions?: LocalTimingAlignOptions,
): Promise<WorkerResult> {
  await fs.mkdir(workDir, { recursive: true });
  // Several queued requests can take the recovery path for the same project.
  const requestId = crypto.randomUUID();
  const outputPath = path.join(workDir, `local-timing-${requestId}.json`);
  const transcriptPath = path.join(workDir, `gemini-transcript-${requestId}.txt`);
  const args = [
    config.localTimingWorker,
    '--audio', wavPath,
    '--transcript-file', transcriptPath,
    '--output', outputPath,
    '--model', config.localWhisperModel,
    '--device', config.localWhisperDevice,
    '--compute-type', config.localWhisperComputeType,
    '--language', config.localWhisperLanguage,
    '--beam-size', String(config.localWhisperBeamSize),
    '--vad-min-silence-ms', String(config.localWhisperVadMinSilenceMs),
    '--emission-cache-dir', emissionCacheDirFor(cacheNamespace),
  ];
  if (!config.localKfaEnabled) args.push('--disable-kfa');
  if (!effectiveWhisperFallbackEnabled(alignOptions)) args.push('--disable-whisper-fallback');
  try {
    await fs.writeFile(transcriptPath, geminiTranscript, 'utf8');
    await runOneShot(config.localTimingPython, args, 'Local Khmer timing');
    try {
      return JSON.parse(await fs.readFile(outputPath, 'utf8')) as WorkerResult;
    } catch (error) {
      throw new Error(`Local timing worker did not produce valid JSON. ${error instanceof Error ? error.message : error}`);
    }
  } finally {
    await Promise.allSettled([transcriptPath, outputPath].map(file => fs.rm(file, { force: true })));
  }
}

export async function prewarmLocalTiming(cacheNamespace?: string) {
  try {
    await requestWorker('warm', {}, cacheNamespace);
    return true;
  } catch (error) {
    console.warn(`[local timing] Persistent worker prewarm skipped: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Compute/cache transcript-independent KFA evidence while the cloud transcript is still running. */
export async function prepareTimingLocally(wavPath: string, cacheNamespace?: string) {
  if (!config.localKfaEnabled) return false;
  try {
    await requestWorker('prepare', { audio: wavPath }, cacheNamespace);
    return true;
  } catch (error) {
    console.warn(`[local timing] Acoustic precomputation skipped; normal alignment will retry. ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function runWindowRequest(
  audio: string,
  cacheNamespace: string,
  request: AlignWindowsRequest,
): Promise<AlignWindowsResult | { prepared: true }> {
  if (!config.localKfaEnabled) throw new LocalTimingUnavailableError();
  const payload = { audio, ...request };
  const alignOptions = { allowWhisperFallback: false };
  let result: unknown;
  try {
    result = await requestWorker('align-windows', payload, cacheNamespace, alignOptions);
  } catch (error) {
    if (!(error instanceof LocalTimingWorkerTransportError)) throw new Error('Local window timing failed.');
    await fs.mkdir(config.workingDir, { recursive: true });
    const workDir = await makeTempDirectory(config.workingDir, 'window-timing-');
    try {
      const input = path.join(workDir, 'request.json');
      const output = path.join(workDir, 'response.json');
      await fs.writeFile(input, JSON.stringify({ ...payload, options: timingOptions(cacheNamespace, alignOptions) }), 'utf8');
      try {
        // Python's ordinary Windows paths need the system long-path opt-in.
        await runOneShot(config.localTimingPython, [
          '-I', '-B', config.localTimingWorker,
          '--align-windows-request', input.length >= 260 ? toWindowsExtendedPath(input) : input,
          '--output', output.length >= 260 ? toWindowsExtendedPath(output) : output,
        ], 'Local window timing');
      } catch (fallbackError) {
        const message = fallbackError instanceof Error ? fallbackError.message : '';
        if (/could not start .*ENOENT|can't open file .*\[Errno 2\]/i.test(message)) {
          throw new LocalTimingUnavailableError();
        }
        throw new Error('Local window timing failed.');
      }
      result = JSON.parse(await fs.readFile(output, 'utf8')) as unknown;
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (!result || typeof result !== 'object') throw new Error('Local window timing returned an invalid response.');
  if ('unavailable' in result && result.unavailable === true) throw new LocalTimingUnavailableError();
  if ('prepared' in result && result.prepared === true && !request.targets.length) return { prepared: true };
  if ('clock' in result && 'targets' in result && Array.isArray(result.targets)) return result as AlignWindowsResult;
  throw new Error('Local window timing returned an invalid response.');
}

export async function alignWindowsLocally(
  wavPath: string, cacheNamespace: string, request: AlignWindowsRequest,
): Promise<AlignWindowsResult> {
  const result = await runWindowRequest(wavPath, cacheNamespace, request);
  if ('clock' in result) return result;
  throw new Error('No window timing targets were submitted.');
}

export async function prepareFullEmission(wavPath: string, cacheNamespace: string): Promise<{ prepared: true }> {
  const result = await runWindowRequest(wavPath, cacheNamespace, {
    budgets: { maxIds: 0, maxCells: 0, maxCellsTargetOnly: 0 }, targets: [],
  });
  if ('prepared' in result) return result;
  throw new Error('Local timing did not prepare acoustic evidence.');
}

export async function invalidateWindowTimingAudio(wavPath: string, cacheNamespace: string): Promise<void> {
  if (!workerProcess || workerProcess.killed) return;
  await requestWorker('invalidate-window-audio', {
    audio: wavPath, cacheNamespace: emissionCacheDirFor(cacheNamespace),
  }, cacheNamespace).catch(() => {});
}

/** Graceful shutdown after an offline caller has finished using the shared worker. */
export async function closeLocalTimingWorker(): Promise<void> {
  await workerQueue;
  const child = workerProcess;
  if (!child) return;
  const closed = once(child, 'close');
  child.stdin.end();
  await closed;
}

export async function alignTimingLocally(
  wavPath: string,
  workDir: string,
  geminiTranscript: string,
  cacheNamespace?: string,
  alignOptions?: LocalTimingAlignOptions,
): Promise<TimingResult> {
  const namespace = inferCacheNamespace(workDir, cacheNamespace);
  const cachePath = await timingCachePath(wavPath, geminiTranscript, namespace, alignOptions);
  const cached = await readTimingResultCache(cachePath);
  if (cached && canReuseLocalTimingResult(cached, alignOptions)) {
    console.log('[local timing] Deterministic timing-result cache hit.');
    return cached;
  }

  let parsed: WorkerResult;
  try {
    parsed = await requestWorker('align', { audio: wavPath, transcript: geminiTranscript }, namespace, alignOptions) as WorkerResult;
  } catch (error) {
    if (error instanceof LocalTimingWorkerTransportError) {
      console.warn(`[local timing] Persistent worker unavailable; using one-shot recovery path. ${error.message}`);
      try {
        parsed = await alignTimingOneShot(wavPath, workDir, geminiTranscript, namespace, alignOptions);
      } catch (fallbackError) {
        const message = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        if (/ENOENT|could not start/i.test(message)) {
          const setup = process.platform === 'win32'
            ? 'Run setup-local-timing-windows.bat once'
            : process.platform === 'darwin'
              ? 'Run bash ./setup-local-timing-macos.sh once'
              : 'Install the local timing Python dependencies';
          throw new Error(`Local timing is not installed. ${setup}, then restart the app. ${message}`);
        }
        throw new Error(`Local timing failed. No Google Cloud timing API was called. ${message}`);
      }
    } else {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Local timing failed. No Google Cloud timing API was called. ${message}`);
    }
  }
  const result = normalizedTimingResult(parsed);
  if (canReuseLocalTimingResult(result, alignOptions)) await writeTimingResultCache(cachePath, result);
  return result;
}
