import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { GoogleGenAI } from '@google/genai';
import { config } from '../apps/server/src/config.ts';
import {
  buildTranscriptionRecognitionHints,
  createInteractionWithRetry,
  geminiCheckpointSignature,
  geminiRetryDelayMs,
  GeminiLanguageMismatchError,
  GeminiUnavailableError,
  implausibleEnglishOnlyKhmerRescue,
  inferTranscriptLanguageFromText,
  khmerTranscriptScriptIssue,
  makePromptOnlyInteraction,
  makeTranscriptionRescueInteraction,
  runGeminiModelChain,
  runModel,
  transcriptionRescueEligible,
} from '../apps/server/src/services/gemini.ts';
import { GeminiRequestTimeoutError } from '../apps/server/src/services/gemini-request-timeout.ts';
import { contextRecognitionHints, parseVocabulary } from '../apps/server/src/services/vocabulary.ts';

async function withExperimentalTranscribeRescue<T>(run: () => Promise<T>) {
  const previous = config.geminiTranscriptionRescueEnabled;
  config.geminiTranscriptionRescueEnabled = true;
  try {
    return await run();
  } finally {
    config.geminiTranscriptionRescueEnabled = previous;
  }
}

test('Accuracy description extracts only bounded exact recognition hints from user text', () => {
  const description = 'This video compares GPT 5.6 Luna and Terra. Preserve the exact model names.';
  const hints = contextRecognitionHints(description);
  assert.deepEqual(hints, ['GPT 5.6 Luna', 'Terra']);
  for (const hint of hints) assert.equal(description.includes(hint), true, `${hint} must be an exact user-authored substring`);
  assert.equal(hints.includes('This'), false);
  assert.equal(hints.includes('Preserve'), false);

  const quoted = 'The speaker mentions “សុខ ដារ៉ា” and `Claude Opus 5.5`.';
  assert.deepEqual(contextRecognitionHints(quoted).slice(0, 2), ['សុខ ដារ៉ា', 'Claude Opus 5.5']);
  assert.deepEqual(contextRecognitionHints('This video is about how people use software for work today.'), []);
});

test('Transcribe recognition hints prioritize all explicit canonicals and aliases before Accuracy-derived hints', () => {
  const entries = parseVocabulary([
    'Alpha | A1 | A2',
    'Beta | B1 | B2',
    'Gamma | G1 | G2',
  ]);
  const merged = buildTranscriptionRecognitionHints(entries, ['GPT 5.6 Luna', 'Terra'], 11);
  assert.deepEqual(merged.hints, ['Alpha', 'Beta', 'Gamma', 'A1', 'A2', 'B1', 'B2', 'G1', 'G2', 'GPT 5.6 Luna', 'Terra']);
  assert.equal(merged.descriptionHintsUsed, 2);

  const noRoom = buildTranscriptionRecognitionHints(entries, ['GPT 5.6 Luna'], 9);
  assert.deepEqual(noRoom.hints, ['Alpha', 'Beta', 'Gamma', 'A1', 'A2', 'B1', 'B2', 'G1', 'G2']);
  assert.equal(noRoom.descriptionHintsUsed, 0, 'derived hints must never evict explicit user-authored aliases');

  const deduped = buildTranscriptionRecognitionHints(parseVocabulary(['Terra']), ['Terra', 'GPT 5.6 Luna'], 100);
  assert.deepEqual(deduped.hints, ['Terra', 'GPT 5.6 Luna']);
  assert.equal(deduped.descriptionHintsUsed, 1);
});

test('prompt-only interaction disables hidden SDK retries and receives the Studio deadline signal', async () => {
  let requestBody: Record<string, unknown> | undefined;
  let requestOptions: Record<string, unknown> | undefined;
  const ai = {
    interactions: {
      create: async (request: Record<string, unknown>, options?: Record<string, unknown>) => {
        requestBody = request;
        requestOptions = options;
        return { output_text: '{"language":"km-KH","fullText":"សួស្តី"}' };
      },
    },
  } as unknown as GoogleGenAI;

  const result = await makePromptOnlyInteraction(
    ai,
    'gemini-3.8-flash',
    { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    'Transcribe this audio.',
  );

  assert.equal(result.nativeVocabularyBias, false);
  assert.equal(requestBody?.model, 'gemini-3.8-flash');
  assert.deepEqual(requestBody?.generation_config, { thinking_level: 'low' });
  assert.equal(typeof requestBody?.system_instruction, 'string');
  assert.deepEqual(requestBody?.input, [
    { type: 'text', text: 'Transcribe this audio.' },
    { type: 'audio', uri: 'https://example.test/audio', mime_type: 'audio/wav' },
  ]);
  assert.equal(Object.hasOwn(requestBody || {}, 'response_format'), true);
  assert.equal(requestOptions?.maxRetries, 0);
  const fetchOptions = requestOptions?.fetchOptions as { signal?: AbortSignal } | undefined;
  assert.ok(fetchOptions?.signal instanceof AbortSignal);
  assert.equal(fetchOptions.signal.aborted, false);
});

test('Helium and pinned Hydrogen jobs use the same private audio and JSON transcript request with explicit low thinking', async () => {
  const requests: Record<string, unknown>[] = [];
  const ai = {
    interactions: {
      create: async (body: Record<string, unknown>) => {
        requests.push(body);
        return { output_text: '{"language":"km-KH","fullText":"សួស្តី"}' };
      },
    },
  } as unknown as GoogleGenAI;

  for (const model of ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-helium', 'gemini-4-hydrogen', 'custom-preview']) {
    await makePromptOnlyInteraction(ai, model, { uri: 'https://example.invalid/audio', mimeType: 'audio/wav' }, 'Listen to this Khmer clip.');
  }
  assert.deepEqual(requests.map((request) => request.model),
    ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-helium', 'gemini-4-hydrogen', 'custom-preview']);
  for (const request of requests) {
    assert.equal(request.store, false);
    assert.equal(typeof request.system_instruction, 'string');
    assert.deepEqual(request.input, [
      { type: 'text', text: 'Listen to this Khmer clip.' },
      { type: 'audio', uri: 'https://example.invalid/audio', mime_type: 'audio/wav' },
    ]);
    const format = request.response_format as { type: string; mime_type: string; schema: { required: string[] } };
    assert.equal(format.type, 'text');
    assert.equal(format.mime_type, 'application/json');
    assert.deepEqual(format.schema.required, ['language', 'fullText']);
  }
  for (const request of requests.slice(0, 4)) {
    assert.deepEqual(request.generation_config, { thinking_level: 'low' });
  }
  assert.equal(Object.hasOwn(requests[4], 'generation_config'), false,
    'custom models retain the existing absence of an explicit thinking configuration');
});

test('Hydrogen low policy invalidates legacy same-job checkpoints created with implicit thinking', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sthang-hydrogen-cache-'));
  try {
    const audioPath = path.join(directory, 'synthetic.wav');
    await fs.writeFile(audioPath, Buffer.alloc(64));
    const llm = { apiKey: 'offline-signature-fixture', model: 'gemini-4-hydrogen', fallbackModel: '' };
    const context = { description: 'Synthetic Khmer speech', vocabulary: [] };
    const newSignature = await geminiCheckpointSignature(audioPath, context, undefined, llm);

    // Historical v5 format deliberately retained here to check migration.
    // It recorded a global thinking setting even when Gemini 4 received no generation_config.
    const stat = await fs.stat(audioPath);
    const inode = Number(stat.ino || 0);
    const audioIdentity = inode
      ? `inode:${Number(stat.dev || 0)}:${inode}:${stat.size}:${Number(stat.mtimeMs).toFixed(3)}`
      : `path:${audioPath}:${stat.size}:${Number(stat.mtimeMs).toFixed(3)}`;
    const keyFingerprint = createHash('sha256').update(llm.apiKey).digest('hex').slice(0, 16);
    const oldSignature = createHash('sha256').update(JSON.stringify({
      version: 'gemini-job-stage-v5',
      audioIdentity,
      context,
      guidance: undefined,
      primaryModel: llm.model,
      fallbackModel: llm.fallbackModel,
      transcriptionRescueEnabled: config.geminiTranscriptionRescueEnabled,
      transcriptionRescueModel: '',
      keyFingerprint,
      nativeVocabularyBias: config.geminiNativeVocabularyBias,
      thinkingLevel: 'low',
    })).digest('hex').slice(0, 32);

    assert.notEqual(newSignature, oldSignature, 'old implicit-thinking Hydrogen result must be invalid');
    const fallbackSignature = await geminiCheckpointSignature(audioPath, context, undefined,
      { ...llm, fallbackModel: 'gemini-3.6-flash' });
    assert.notEqual(newSignature, fallbackSignature, 'fallback request policy changes the job checkpoint');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a 504 fast-fails the current context-aware model instead of consuming more long retries', async () => {
  let calls = 0;
  const ai = {
    interactions: {
      create: async () => {
        calls += 1;
        throw Object.assign(new Error('gateway timeout'), { status: 504 });
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    createInteractionWithRetry(
      ai,
      'gemini-3.7-flash',
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe this audio.',
    ),
    (error: unknown) => (error as { status?: number }).status === 504,
  );
  assert.equal(calls, 1);
});

test('a 429 fast-fails the current context-aware model and is eligible for transcription rescue', async () => {
  let calls = 0;
  const error = Object.assign(new Error('rate limited'), {
    status: 429,
    headers: { 'retry-after': '60' },
  });
  const ai = {
    interactions: {
      create: async () => {
        calls += 1;
        throw error;
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    createInteractionWithRetry(
      ai,
      'gemini-3.7-flash',
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe this audio.',
    ),
    (reason: unknown) => (reason as { status?: number }).status === 429,
  );
  assert.equal(calls, 1, '429 must not honor a long Retry-After on the same context-aware model');
  assert.equal(transcriptionRescueEligible(error), true);
});

test('ordinary 503 retries remain bounded and an exhausted chain never restarts itself', async () => {
  const previous = {
    geminiMaxRetries: config.geminiMaxRetries,
    geminiRetryBaseMs: config.geminiRetryBaseMs,
    geminiRetryMaxMs: config.geminiRetryMaxMs,
    geminiTranscriptionRescueEnabled: config.geminiTranscriptionRescueEnabled,
  };
  Object.assign(config, {
    geminiMaxRetries: 2,
    geminiRetryBaseMs: 1,
    geminiRetryMaxMs: 2,
    geminiTranscriptionRescueEnabled: false,
  });
  try {
    for (const fallbackModel of ['gemini-3.6-flash', 'gemini-3.7-flash', '']) {
      const calls: string[] = [];
      const ai = {
        interactions: {
          create: async (request: { model?: string }) => {
            calls.push(String(request.model || ''));
            throw Object.assign(new Error('synthetic provider unavailable'), { status: 503 });
          },
        },
      } as unknown as GoogleGenAI;
      await assert.rejects(
        runGeminiModelChain(
          ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
          'Synthetic fixture.', [], undefined, { model: 'gemini-3.8-flash', fallbackModel },
        ),
        GeminiUnavailableError,
      );
      assert.deepEqual(calls, fallbackModel === 'gemini-3.6-flash'
        ? ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.6-flash', 'gemini-3.6-flash']
        : ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.8-flash']);
    }
  } finally {
    Object.assign(config, previous);
  }
});

test('alias requests and successful transcript provenance use the canonical model', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        return { output_text: '{"language":"km-KH","fullText":"សួស្តី"}' };
      },
    },
  } as unknown as GoogleGenAI;
  const result = await runGeminiModelChain(
    ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    'Synthetic fixture.', [], undefined, { model: 'models/gemini-3.7-flash', fallbackModel: '' },
  );
  assert.deepEqual(calls, ['gemini-3.8-flash']);
  assert.equal(result.textModel, 'gemini-3.8-flash');
  assert.equal(result.fallbackUsed, false);
});

test('a 503 beyond the retry budget tries the independent fallback without retrying early', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        const model = String(request.model || '');
        calls.push(model);
        if (model === 'gemini-3.8-flash') {
          throw Object.assign(new Error('provider 503 response'), {
            status: 503,
            headers: new Headers({ 'Retry-After': '300' }),
          });
        }
        return { output_text: '{"language":"km-KH","fullText":"សួស្តី"}' };
      },
    },
  } as unknown as GoogleGenAI;

  const result = await runGeminiModelChain(
    ai,
    { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    'Transcribe synthetic audio.',
    [],
    undefined,
    { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
  );
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.textModel, 'gemini-3.6-flash');
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash']);
});

test('retry backoff honors supported provider delays and rejects over-budget delays', () => {
  const originalBase = config.geminiRetryBaseMs;
  const originalMax = config.geminiRetryMaxMs;
  config.geminiRetryBaseMs = 250;
  config.geminiRetryMaxMs = 1200;
  try {
    assert.equal(geminiRetryDelayMs({ status: 500, headers: { 'retry-after': '300' } }, 1, 750), null);
    assert.equal(geminiRetryDelayMs({ status: 500, headers: { 'Retry-After': '0' } }, 1, 250), 500);
    assert.equal(geminiRetryDelayMs({ status: 503, headers: new Headers({ 'retry-after': new Date(Date.now() + 60_000).toUTCString() }) }, 1), null);
    config.geminiRetryMaxMs = 60_000;
    assert.equal(geminiRetryDelayMs({ status: 503, headers: { 'retry-after': '30' } }, 1), 30_000);
    assert.equal(geminiRetryDelayMs({ status: 503, headers: { 'retry-after': '30' } }, 1, 750), 30_750);
    assert.equal(geminiRetryDelayMs({ status: 503, headers: { 'retry-after': '60' } }, 1, 750), 60_000);
  } finally {
    config.geminiRetryBaseMs = originalBase;
    config.geminiRetryMaxMs = originalMax;
  }
});

test('a provider Retry-After beyond the retry budget never causes an early retry', async () => {
  const originalMax = config.geminiRetryMaxMs;
  const originalRetries = config.geminiMaxRetries;
  config.geminiRetryMaxMs = 1000;
  config.geminiMaxRetries = 1;
  let calls = 0;
  const ai = {
    interactions: {
      create: async () => {
        calls += 1;
        throw Object.assign(new Error('upstream capacity unavailable'), {
          status: 500,
          headers: { 'retry-after': '300' },
        });
      },
    },
  } as unknown as GoogleGenAI;
  try {
    await assert.rejects(
      createInteractionWithRetry(
        ai,
        'gemini-3.8-flash',
        { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
        'Transcribe synthetic audio.',
      ),
      (error: unknown) => (error as { status?: number }).status === 500,
    );
    assert.equal(calls, 1);
  } finally {
    config.geminiRetryMaxMs = originalMax;
    config.geminiMaxRetries = originalRetries;
  }
});

test('redirected aliases never trigger a second attempt on the same effective Gemini model', async () => {
  for (const models of [
    { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.7-flash' },
    { model: 'gemini-3.7-flash', fallbackModel: 'models/gemini-3.8-flash' },
  ]) {
    const calls: string[] = [];
    const ai = {
      interactions: {
        create: async (request: { model?: string }) => {
          calls.push(String(request.model || ''));
          throw Object.assign(new Error('provider sensitive payload'), { status: 429 });
        },
      },
    } as unknown as GoogleGenAI;
    await assert.rejects(
      runGeminiModelChain(
        ai,
        { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
        'Transcribe synthetic audio.',
        [],
        undefined,
        models,
      ),
      (error: unknown) => error instanceof GeminiUnavailableError
        && /Google is rate-limiting/.test(error.message)
        && !error.message.includes('sensitive payload'),
    );
    assert.deepEqual(calls, ['gemini-3.8-flash']);
  }
});

test('terminal provider 503 is sanitized when no independent fallback is configured', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        throw Object.assign(new Error('raw provider user-owned transcript and key fixture'), {
          status: 503,
          body: 'private input data fixture',
          headers: { 'retry-after': '300' },
        });
      },
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe synthetic audio.',
      [],
      undefined,
      { model: 'gemini-3.8-flash', fallbackModel: '' },
    ),
    (error: unknown) => error instanceof GeminiUnavailableError
      && /temporarily unavailable \(HTTP 503\)/.test(error.message)
      && !/raw provider|private input|key fixture/.test(error.message),
  );
  assert.deepEqual(calls, ['gemini-3.8-flash']);
});

test('terminal Gemini failures identify the local deadline or provider status in Activity', async (t) => {
  const cases = [
    [new GeminiRequestTimeoutError(1_000), 'Studio stopped waiting for Gemini after the request timed out.'],
    [{ status: 408 }, 'The Gemini request timed out (HTTP 408).'],
    [{ status: 504 }, 'The Gemini request timed out (HTTP 504).'],
    [{ rawResponse: { status: 502 } }, 'The Gemini request failed with a server error (HTTP 502).'],
    [{}, 'Studio could not complete the request to Gemini.'],
  ] as const;
  for (const [error, reason] of cases) {
    await t.test(reason, async () => {
      const failure = Object.assign(error, {
        message: 'network failure with private transcript fixture',
        body: 'private provider body fixture',
        headers: { 'retry-after': '300' },
      });
      const ai = { interactions: { create: async () => { throw failure; } } } as unknown as GoogleGenAI;
      await assert.rejects(
        runGeminiModelChain(
          ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
          'Transcribe synthetic audio.', [], undefined, { model: 'gemini-3.8-flash', fallbackModel: '' },
        ),
        { name: 'GeminiUnavailableError', message: `${reason} Your video and project are safe. Use Resume in Activity to try again.` },
      );
    });
  }
});

test('a failed compatibility pass reports its own HTTP 503 after earlier timeouts', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model: string }) => {
        calls.push(request.model);
        throw { status: request.model === config.geminiTranscriptionRescueModel ? 503 : 504, message: 'private provider fixture' };
      },
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    withExperimentalTranscribeRescue(() => runGeminiModelChain(
      ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe synthetic audio.', [], undefined, { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
    )),
    {
      name: 'GeminiUnavailableError',
      message: 'Gemini is temporarily unavailable (HTTP 503). Studio also tried a compatibility transcription pass. Your video and project are safe. Use Resume in Activity to try again.',
    },
  );
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash', config.geminiTranscriptionRescueModel]);
});

test('explicit HTTP 400 remains terminal despite transient-looking provider text', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        throw Object.assign(new Error('temporarily unavailable; includes private transcript fixture'), {
          statusCode: 400,
          body: 'private transcript fixture',
        });
      },
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe synthetic audio.',
      [],
      undefined,
      { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
    ),
    (error: unknown) => error instanceof Error
      && /rejected the Gemini transcription request/.test(error.message)
      && !/temporarily unavailable|private transcript fixture/.test(error.message),
  );
  assert.deepEqual(calls, ['gemini-3.8-flash']);
});

test('structured content blocks show safe guidance across SDK error envelopes without fallback', async () => {
  const privateMessage = 'private transcript fixture; temporarily unavailable; selected model fixture';
  const blocked = { code: 'content_blocked', message: privateMessage };
  const shapes = [
    { code: blocked.code },
    { error: blocked },
    { error: { error: blocked } },
    { cause: { error: blocked } },
    { body: JSON.stringify({ error: blocked }) },
    { cause: { body: JSON.stringify(blocked) } },
  ];
  for (const status of [400, 422]) {
    for (const shape of shapes) {
      const calls: string[] = [];
      const providerError = Object.assign(new Error(privateMessage), { status }, shape);
      const ai = { interactions: { create: async (request: { model?: string }) => {
        calls.push(String(request.model));
        throw providerError;
      } } } as unknown as GoogleGenAI;
      await assert.rejects(
        runGeminiModelChain(ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
          'Synthetic fixture.', [], undefined, { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' }),
        (error: unknown) => error instanceof Error
          && error.message === "Google's safety filters blocked this transcription request. Your project is unchanged."
          && error.cause === providerError,
      );
      assert.deepEqual(calls, ['gemini-3.8-flash']);
    }
  }
});

test('unrecognized client rejections stay neutral even when provider text mentions safety or models', async () => {
  for (const status of [400, 422]) {
    for (const body of [
      'content_blocked: private prompt fixture',
      JSON.stringify({ message: 'content_blocked; safety filters; selected model; private prompt fixture' }),
      JSON.stringify({ error: { code: 'invalid_argument', message: 'content_blocked' } }),
      JSON.stringify({ error: { code: 'content_blocked' }, padding: 'x'.repeat(16_384) }),
    ]) {
      let calls = 0;
      const ai = { interactions: { create: async () => {
        calls += 1;
        throw Object.assign(new Error('content_blocked; safety filters; selected model; private prompt fixture'), { status, body });
      } } } as unknown as GoogleGenAI;
      await assert.rejects(
        runGeminiModelChain(ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
          'Synthetic fixture.', [], undefined, { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' }),
        (error: unknown) => error instanceof Error
          && error.message === 'Google rejected the Gemini transcription request. Studio could not identify the rejection reason. Your project is unchanged.',
      );
      assert.equal(calls, 1);
    }
  }
});

test('a content block on the configured fallback stops without experimental rescue', async () => {
  await withExperimentalTranscribeRescue(async () => {
    const calls: string[] = [];
    const ai = { interactions: { create: async (request: { model?: string }) => {
      calls.push(String(request.model));
      if (calls.length === 1) throw Object.assign(new Error('Synthetic unavailable'), { status: 503, headers: { 'retry-after': '300' } });
      throw Object.assign(new Error('private prompt fixture'), { status: 400, error: { error: { code: 'content_blocked' } } });
    } } } as unknown as GoogleGenAI;
    await assert.rejects(
      runGeminiModelChain(ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
        'Synthetic fixture.', [], undefined, { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' }),
      (error: unknown) => error instanceof Error
        && error.message === "Google's safety filters blocked this transcription request. Your project is unchanged.",
    );
    assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash']);
  });
});

test('statusless terminal SDK errors never expose raw provider text', async () => {
  let calls = 0;
  const ai = {
    interactions: {
      create: async () => {
        calls += 1;
        throw new Error('raw provider body: user prompt fixture');
      },
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    runGeminiModelChain(
      ai, { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Synthetic fixture.', [], undefined, { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
    ),
    (error: unknown) => error instanceof Error
      && /transcription request could not be completed/.test(error.message)
      && !/raw provider|user prompt fixture/.test(error.message),
  );
  assert.equal(calls, 1);
});

test('authentication and missing-model provider errors show bounded guidance', async () => {
  for (const [status, expected] of [
    [403, /rejected access for this Gemini key/],
    [404, /selected Gemini model is unavailable/],
  ] as const) {
    let calls = 0;
    const ai = {
      interactions: {
        create: async () => {
          calls += 1;
          throw Object.assign(new Error('provider context and key fixture'), { status });
        },
      },
    } as unknown as GoogleGenAI;
    await assert.rejects(
      runGeminiModelChain(
        ai,
        { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
        'Transcribe synthetic audio.',
        [],
        undefined,
        { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
      ),
      (error: unknown) => error instanceof Error
        && expected.test(error.message)
        && !/provider context|key fixture/.test(error.message),
    );
    assert.equal(calls, 1);
  }
});

test('default full generation rate-limit chain stops after distinct 3.8 then 3.6 without Transcribe', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: Record<string, unknown>) => {
        const model = String(request.model || '');
        calls.push(model);
        throw Object.assign(new Error('rate limited'), { status: 429, headers: { 'retry-after': '60' } });
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe this audio with topic context.',
      parseVocabulary(['Sthang']),
      undefined,
      { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
      contextRecognitionHints('This video compares GPT 5.6 Luna and Terra. Preserve the exact model names.'),
    ),
    /Google is rate-limiting this Gemini key\/project/,
  );

  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash']);
});

test('experimental rescue opt-in runs one strict-Khmer Transcribe pass with Accuracy hints', async () => {
  const calls: string[] = [];
  let transcribeRequest: Record<string, unknown> | undefined;
  const ai = {
    interactions: {
      create: async (request: Record<string, unknown>) => {
        const model = String(request.model || '');
        calls.push(model);
        if (model === 'gemini-3.8-flash' || model === 'gemini-3.6-flash') {
          throw Object.assign(new Error('rate limited'), { status: 429, headers: { 'retry-after': '60' } });
        }
        if (model === 'gemini-3.5-transcribe') {
          transcribeRequest = request;
          return { output_text: 'សួស្តី Sthang GPT 5.6 Luna Terra' };
        }
        throw new Error(`Unexpected model ${model}`);
      },
    },
  } as unknown as GoogleGenAI;

  const result = await withExperimentalTranscribeRescue(() => runGeminiModelChain(
    ai,
    { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    'Transcribe this audio with topic context.',
    parseVocabulary(['Sthang']),
    undefined,
    { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
    contextRecognitionHints('This video compares GPT 5.6 Luna and Terra. Preserve the exact model names.'),
  ));

  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-transcribe']);
  assert.equal(result.textModel, 'gemini-3.5-transcribe');
  assert.equal(result.contextMode, 'vocabulary-only');
  assert.equal(result.descriptionHintsUsed, 2);
  const generationConfig = transcribeRequest?.generation_config as { transcription_config?: Record<string, unknown> } | undefined;
  assert.deepEqual(generationConfig?.transcription_config?.language_codes, ['km-KH']);
  assert.deepEqual(generationConfig?.transcription_config?.custom_vocabulary, ['Sthang', 'GPT 5.6 Luna', 'Terra']);
  assert.equal(Object.hasOwn(transcribeRequest || {}, 'system_instruction'), false);
  assert.deepEqual(transcribeRequest?.input, [{ type: 'audio', uri: 'https://example.test/audio', mime_type: 'audio/wav' }]);
});

test('blank fallback stops a 429 after the primary and does not run compatibility rescue', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        throw Object.assign(new Error('rate limited'), { status: 429 });
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe this audio.',
      [],
      undefined,
      { model: 'gemini-3.7-flash', fallbackModel: '' },
    ),
    /Google is rate-limiting this Gemini key\/project/,
  );
  assert.deepEqual(calls, ['gemini-3.8-flash']);
});

test('guided review never falls through to Transcribe on 429', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        throw Object.assign(new Error('rate limited'), { status: 429 });
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Review this candidate with context.',
      [],
      { variant: 'alternative', baselineText: 'baseline' },
      { model: 'gemini-3.7-flash', fallbackModel: 'gemini-3.6-flash' },
    ),
    /Google is rate-limiting this Gemini key\/project/,
  );
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash']);
});

test('opted-in Transcribe 429 is terminal after exactly three total model calls', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        throw Object.assign(new Error('rate limited'), { status: 429 });
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    withExperimentalTranscribeRescue(() => runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe this audio.',
      [],
      undefined,
      { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
    )),
    /Google is rate-limiting this Gemini key\/project/,
  );
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-transcribe']);
});

test('transcription rescue is one audio-only verbatim request with bounded protected vocabulary', async () => {
  let requestBody: Record<string, unknown> | undefined;
  let requestOptions: Record<string, unknown> | undefined;
  const ai = {
    interactions: {
      create: async (request: Record<string, unknown>, options?: Record<string, unknown>) => {
        requestBody = request;
        requestOptions = options;
        return { output_text: 'សួស្តី OpenAI' };
      },
    },
  } as unknown as GoogleGenAI;
  const hints = Array.from({ length: 120 }, (_value, index) => `Term ${index + 1}`);

  const result = await makeTranscriptionRescueInteraction(
    ai,
    'gemini-3.5-transcribe',
    { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    hints,
  );

  assert.equal(result.outputText, 'សួស្តី OpenAI');
  assert.equal(requestBody?.model, 'gemini-3.5-transcribe');
  assert.equal(Object.hasOwn(requestBody || {}, 'system_instruction'), false);
  assert.equal(Object.hasOwn(requestBody || {}, 'response_format'), false);
  assert.deepEqual(requestBody?.input, [{ type: 'audio', uri: 'https://example.test/audio', mime_type: 'audio/wav' }]);
  const generationConfig = requestBody?.generation_config as { transcription_config?: Record<string, unknown> } | undefined;
  assert.deepEqual(generationConfig?.transcription_config?.language_codes, []);
  assert.deepEqual(generationConfig?.transcription_config?.mode, { type: 'verbatim' });
  const customVocabulary = generationConfig?.transcription_config?.custom_vocabulary as string[] | undefined;
  assert.equal(customVocabulary?.length, 100);
  assert.deepEqual(customVocabulary, hints.slice(0, 100));
  assert.equal(requestOptions?.maxRetries, 0);
  const fetchOptions = requestOptions?.fetchOptions as { signal?: AbortSignal } | undefined;
  assert.ok(fetchOptions?.signal instanceof AbortSignal);
});

test('a user-configured Gemini Transcribe model uses the dedicated audio-only adapter', async () => {
  let requestBody: Record<string, unknown> | undefined;
  const ai = {
    interactions: {
      create: async (request: Record<string, unknown>) => {
        requestBody = request;
        return { output_text: 'សួស្តី Sthang' };
      },
    },
  } as unknown as GoogleGenAI;

  const result = await runModel(
    ai,
    'gemini-3.5-transcribe',
    { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    'This general-model prompt must not be sent.',
    parseVocabulary(['Sthang']),
    undefined,
    contextRecognitionHints('This clip compares GPT 5.6 Luna with Sthang.'),
  );

  assert.equal(result.transcript.fullText, 'សួស្តី Sthang');
  assert.equal(result.transcript.language, 'km-KH');
  assert.equal(result.contextMode, 'vocabulary-only');
  assert.deepEqual(requestBody?.input, [{ type: 'audio', uri: 'https://example.test/audio', mime_type: 'audio/wav' }]);
  assert.equal(Object.hasOwn(requestBody || {}, 'system_instruction'), false);
  assert.equal(Object.hasOwn(requestBody || {}, 'response_format'), false);
  const generationConfig = requestBody?.generation_config as { transcription_config?: Record<string, unknown> } | undefined;
  assert.deepEqual(generationConfig?.transcription_config?.language_codes, []);
  assert.deepEqual(generationConfig?.transcription_config?.mode, { type: 'verbatim' });
  assert.deepEqual(generationConfig?.transcription_config?.custom_vocabulary, ['Sthang', 'GPT 5.6 Luna']);
  assert.equal(result.descriptionHintsUsed, 1);
});

test('Transcribe rescue infers transcript language from returned script instead of hard-coding Khmer', () => {
  assert.equal(inferTranscriptLanguageFromText('សួស្តី OpenAI'), 'km-KH');
  assert.equal(inferTranscriptLanguageFromText('Hello from OpenAI'), 'en-US');
  assert.equal(inferTranscriptLanguageFromText('12345'), 'und');
});

test('Khmer-first script guard rejects English-only and Thai/Lao contamination while preserving valid code-switching', () => {
  assert.equal(implausibleEnglishOnlyKhmerRescue('This is a completely English transcript returned for a Khmer-first video.', 'km'), true);
  assert.equal(implausibleEnglishOnlyKhmerRescue('ខ្ញុំកំពុងនិយាយអំពី OpenAI GPT-5', 'km'), false);
  assert.equal(implausibleEnglishOnlyKhmerRescue('OpenAI GPT-5', 'km'), true);
  assert.equal(implausibleEnglishOnlyKhmerRescue('This is a normal English-only source clip.', 'en'), false);
  assert.equal(khmerTranscriptScriptIssue('ខ្ញុំនិយាយ OpenAI GPT-5', [], 'km'), null);
  assert.equal(khmerTranscriptScriptIssue('ខ្ញុំនិយាយ ภาษาไทย', [], 'km'), 'thai-lao-contamination');
  assert.equal(khmerTranscriptScriptIssue('ខ្ញុំនិយាយ ພາສາລາວ', [], 'km'), 'thai-lao-contamination');
  assert.equal(khmerTranscriptScriptIssue('ภาษาไทย', [], 'km'), 'thai-lao-contamination');
  assert.equal(khmerTranscriptScriptIssue('ພາສາລາວ', [], 'km'), 'thai-lao-contamination');
  const protectedTerms = parseVocabulary(['Bangkok | กรุงเทพฯ', 'Vientiane | ວຽງຈັນ']);
  assert.equal(khmerTranscriptScriptIssue('ខ្ញុំទៅ กรุงเทพฯ និង ວຽງຈັນ', protectedTerms, 'km'), null);
  assert.equal(khmerTranscriptScriptIssue('ខ្ញុំទៅ กรุงเทพฯ ប៉ុន្តែមាន ภาษาไทย ផ្សេងទៀត', protectedTerms, 'km'), 'thai-lao-contamination');
});

test('manually selected Transcribe may auto-detect a genuine English source', async () => {
  let calls = 0;
  const ai = {
    interactions: {
      create: async () => {
        calls += 1;
        return { output_text: 'Hello world' };
      },
    },
  } as unknown as GoogleGenAI;

  const result = await runModel(
    ai,
    'gemini-3.5-transcribe',
    { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    'This general-model prompt must not be sent.',
    [],
  );
  assert.equal(result.transcript.language, 'en-US');
  assert.equal(calls, 1);
});

test('manually selected Transcribe may return genuine English through the full model chain', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        return { output_text: 'Hello world from OpenAI' };
      },
    },
  } as unknown as GoogleGenAI;

  const result = await runGeminiModelChain(
    ai,
    { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
    'This prompt is intentionally ignored by the dedicated model.',
    [],
    undefined,
    { model: 'gemini-3.5-transcribe', fallbackModel: '' },
  );
  assert.equal(result.fullText, 'Hello world from OpenAI');
  assert.equal(result.language, 'en-US');
  assert.deepEqual(calls, ['gemini-3.5-transcribe']);
});

test('opted-in Khmer compatibility rescue fails closed on substantial English-only output', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        const model = String(request.model || '');
        calls.push(model);
        if (model === 'gemini-3.8-flash' || model === 'gemini-3.6-flash') {
          throw Object.assign(new Error('rate limited'), { status: 429 });
        }
        return { output_text: 'This is a fully English transcription of the entire source clip and should not be published.' };
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    withExperimentalTranscribeRescue(() => runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe this audio.',
      [],
      undefined,
      { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
    )),
    (error: unknown) => error instanceof GeminiLanguageMismatchError
      && /AI transcription returned English-only text/.test(error.message),
  );
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-transcribe']);
});

test('Khmer-first general Gemini output rejects unexpected Thai/Lao script before failover or persistence', async () => {
  const calls: string[] = [];
  const ai = {
    interactions: {
      create: async (request: { model?: string }) => {
        calls.push(String(request.model || ''));
        return { output_text: '{"language":"km-KH","fullText":"សួស្តី ภาษาไทย"}' };
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    runGeminiModelChain(
      ai,
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Transcribe this audio.',
      [],
      undefined,
      { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.7-flash' },
    ),
    (error: unknown) => error instanceof GeminiLanguageMismatchError
      && /unexpected Thai\/Lao script/.test(error.message),
  );
  assert.deepEqual(calls, ['gemini-3.8-flash']);
});

test('a transcription-only model cannot silently ignore guided review instructions', async () => {
  let calls = 0;
  const ai = {
    interactions: {
      create: async () => {
        calls += 1;
        return { output_text: 'unexpected' };
      },
    },
  } as unknown as GoogleGenAI;

  await assert.rejects(
    runModel(
      ai,
      'gemini-3.5-transcribe',
      { uri: 'https://example.test/audio', mimeType: 'audio/wav' },
      'Review this candidate with context.',
      parseVocabulary(['Sthang']),
      { variant: 'alternative', baselineText: 'សួស្តី' },
    ),
    /transcription-only and cannot run this context-aware review pass/,
  );
  assert.equal(calls, 0);
});
