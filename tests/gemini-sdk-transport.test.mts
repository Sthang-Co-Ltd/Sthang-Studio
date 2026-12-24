import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleGenAI } from '@google/genai';
import { config } from '../apps/server/src/config.js';
import { makePromptOnlyInteraction, makeTranscriptionRescueInteraction, runGeminiModelChain } from '../apps/server/src/services/gemini.js';

const uploaded = { uri: 'https://example.invalid/synthetic-audio', mimeType: 'audio/wav' };
const responseText = '{"language":"km-KH","fullText":"សួស្តី"}';

async function offlineSdk(run: (client: GoogleGenAI) => Promise<void>, transport: typeof fetch) {
  const original = globalThis.fetch;
  // No live provider requests or real credentials are permitted in this test.
  globalThis.fetch = transport;
  try {
    await run(new GoogleGenAI({ apiKey: 'non-secret-offline-fixture', httpOptions: { fetch: transport } }));
  } finally {
    globalThis.fetch = original;
  }
}

test('real GenAI SDK preserves Studio request/privacy shapes without network', async () => {
  const requests: Record<string, unknown>[] = [];
  const vocabulary = config.geminiNativeVocabularyBias;
  config.geminiNativeVocabularyBias = true;
  try {
    await offlineSdk(async (client) => {
      const prompt = await makePromptOnlyInteraction(client, 'gemini-3.8-flash', uploaded, 'Transcribe synthetic audio.');
      const rescue = await makeTranscriptionRescueInteraction(client, 'gemini-3.5-transcribe', uploaded, ['Sthang'], ['km-KH']);
      assert.equal(prompt.outputText, responseText);
      assert.equal(rescue.outputText, responseText);
      assert.equal(rescue.nativeVocabularyBias, true);
    }, async (input, options) => {
      const request = input instanceof Request ? input : new Request(input, options);
      assert.equal(request.method, 'POST');
      requests.push(JSON.parse(await request.text()));
      return new Response(JSON.stringify({ id: 'offline-id', object: 'interaction', status: 'completed', model: 'gemini-3.8-flash', output_text: responseText, outputs: [] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });
  } finally {
    config.geminiNativeVocabularyBias = vocabulary;
  }
  assert.equal(requests.length, 2);
  for (const body of requests) assert.equal(body.store, false);
  assert.deepEqual(requests[0].input, [
    { type: 'text', text: 'Transcribe synthetic audio.' },
    { type: 'audio', uri: uploaded.uri, mime_type: uploaded.mimeType },
  ]);
  assert.deepEqual(requests[0].generation_config, { thinking_level: 'low' });
  assert.equal((requests[0].response_format as Record<string, unknown>).mime_type, 'application/json');
  assert.deepEqual(requests[1].input, [{ type: 'audio', uri: uploaded.uri, mime_type: uploaded.mimeType }]);
  assert.deepEqual(requests[1].generation_config, { transcription_config: {
    language_codes: ['km-KH'], mode: { type: 'verbatim' }, custom_vocabulary: ['Sthang'],
  } });
});

test('real GenAI SDK serializes Helium and existing caption models with low thinking', async () => {
  const requests: Record<string, unknown>[] = [];
  await offlineSdk(async (client) => {
    for (const model of ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-helium', 'gemini-4-hydrogen', 'custom-preview']) {
      const answer = await makePromptOnlyInteraction(client, model, uploaded, 'Keep the exact spoken Khmer wording.');
      assert.equal(answer.outputText, responseText);
    }
  }, async (input, options) => {
    const request = input instanceof Request ? input : new Request(input, options);
    assert.equal(request.method, 'POST');
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    requests.push(body);
    return new Response(JSON.stringify({
      id: 'offline-model-id', object: 'interaction', status: 'completed',
      model: body.model, output_text: responseText, outputs: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  assert.deepEqual(requests.map((body) => body.model),
    ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-helium', 'gemini-4-hydrogen', 'custom-preview']);
  for (const body of requests) {
    assert.equal(body.store, false);
    assert.equal(typeof body.system_instruction, 'string');
    assert.deepEqual(body.input, [
      { type: 'text', text: 'Keep the exact spoken Khmer wording.' },
      { type: 'audio', uri: uploaded.uri, mime_type: uploaded.mimeType },
    ]);
    const responseFormat = body.response_format as {
      type: string; mime_type: string; schema: { required: string[] };
    };
    assert.equal(responseFormat.type, 'text');
    assert.equal(responseFormat.mime_type, 'application/json');
    assert.deepEqual(responseFormat.schema.required, ['language', 'fullText']);
  }
  for (const body of requests.slice(0, 4)) {
    assert.deepEqual(body.generation_config, { thinking_level: 'low' });
  }
  assert.equal(Object.hasOwn(requests[4], 'generation_config'), false);
});

test('real GenAI SDK performs one transport attempt for a transient provider response', async () => {
  let calls = 0;
  await offlineSdk(async (client) => {
    await assert.rejects(makePromptOnlyInteraction(client, 'gemini-3.8-flash', uploaded, 'Synthetic fixture.'));
  }, async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { code: 503, message: 'offline test unavailable' } }), {
      status: 503, headers: { 'content-type': 'application/json' },
    });
  });
  assert.equal(calls, 1, 'Studio owns retries; the SDK must not add hidden attempts');
});

test('real GenAI SDK content_blocked errors show safety guidance without exposing provider context or trying fallback', async () => {
  let calls = 0;
  await offlineSdk(async (client) => {
    await assert.rejects(
      runGeminiModelChain(client, uploaded, 'Synthetic fixture.', [], undefined,
        { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' }),
      (error: unknown) => error instanceof Error
        && error.message === "Google's safety filters blocked this transcription request. Your project is unchanged.",
    );
  }, async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: {
      code: 'content_blocked',
      message: 'Input blocked; private audio, prompt, URL and key fixture must not reach Activity.',
    } }), { status: 400, headers: { 'content-type': 'application/json' } });
  });
  assert.equal(calls, 1);
});

test('real GenAI SDK preserves over-budget Retry-After and reaches a distinct fallback without retrying early', async () => {
  const calls: string[] = [];
  await offlineSdk(async (client) => {
    const result = await runGeminiModelChain(
      client,
      uploaded,
      'Transcribe synthetic audio.',
      [],
      undefined,
      { model: 'gemini-3.8-flash', fallbackModel: 'gemini-3.6-flash' },
    );
    assert.equal(result.textModel, 'gemini-3.6-flash');
    assert.equal(result.fallbackUsed, true);
  }, async (input, options) => {
    const request = input instanceof Request ? input : new Request(input, options);
    const model = String((JSON.parse(await request.text()) as { model?: string }).model || '');
    calls.push(model);
    if (model === 'gemini-3.8-flash') {
      return new Response(JSON.stringify({ error: { code: 503, message: 'offline test unavailable' } }), {
        status: 503, headers: { 'content-type': 'application/json', 'retry-after': '300' },
      });
    }
    return new Response(JSON.stringify({
      id: 'offline-fallback-id',
      object: 'interaction',
      status: 'completed',
      model,
      output_text: responseText,
      outputs: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash']);
});

// Strict transport-abort propagation is an explicitly known inherited Node
// Request.clone limitation under GC. Run npm run diagnose:gemini-abort; do not
// mistake this stable request/retry suite for proof of transport cancellation.
