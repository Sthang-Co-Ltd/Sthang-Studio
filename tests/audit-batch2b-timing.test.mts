import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildCaptionWordTimingForExactText, resolveCaptionWordTiming, type CaptionProject, type CaptionSegment,
} from '@kcs/shared';
import { config } from '../apps/server/src/config.js';
import { alignGeminiToTiming } from '../apps/server/src/services/alignment.js';
import {
  alignTimingLocally, closeLocalTimingWorker, localTimingCacheSettings, normalizeLocalTimingWords, prewarmLocalTiming,
} from '../apps/server/src/services/local-timing.js';
import { segmentTimedTokens } from '../apps/server/src/services/segmenter.js';
import { joinTokens, normalizeForMatch, tokenizeText } from '../apps/server/src/services/tokenizer.js';
import type { TimingWord } from '../apps/server/src/services/timing-types.js';
import { mapHighlightWords } from '../apps/server/src/services/word-highlight-engine.js';
import { WordHighlightPublicationError } from '../apps/web/src/api.ts';
import { highlightMediaFingerprint, runWordHighlightPass } from '../apps/web/src/word-highlight-apply.ts';

const direct = (text: string, words: TimingWord[], duration = 1_000) => alignGeminiToTiming(text, {
  engine: 'kfa-local', provider: 'local', model: 'fixture', directAlignment: true, transcript: text, words,
}, duration);

test('direct path score survives alignment independently of ASR probability, lexical score and readiness', () => {
  const result = direct('hello', [{ text: 'hello', startMs: 22, endMs: 50, confidence: 0.03 }]);
  const [word] = result.tokens;
  assert.equal(word.acousticScore, 0.03);
  assert.equal(word.confidence, undefined);
  assert.equal(word.alignmentScore, 1);
  const [cue] = segmentTimedTokens(result.tokens, { mode: 'word' });
  assert.equal(cue.timingQuality, 'high');
  assert.equal(resolveCaptionWordTiming(cue).state, 'ready');
});

test('short anchors, derived splits and interpolated words stay inside the available time', () => {
  const words = [
    { text: 'alpha', startMs: 85, endMs: 94 }, { text: 'beta', startMs: 96, endMs: 100 },
  ];
  const aligned = direct('alpha missing beta tail', words, 100);
  assert.deepEqual(aligned.tokens.map(t => [t.startMs, t.endMs]), [[85, 94], [94, 96], [96, 100], [100, 100]]);
  assert.deepEqual(direct('beta', [{ text: 'beta', startMs: 125, endMs: 180 }], 100)
    .tokens.map(t => [t.startMs, t.endMs]), [[100, 100]]);
  const compound = { text: 'one two three', startMs: 84, endMs: 95 };
  for (const tokens of [
    direct(compound.text, [compound]).tokens,
    normalizeLocalTimingWords([compound], { engine: 'faster-whisper-local', directAlignment: false }),
  ]) {
    assert.equal(tokens.length, 3);
    assert.equal(tokens[0].startMs, 84);
    assert.equal(tokens.at(-1)?.endMs, 95);
    assert.ok(tokens.every((t, i) => t.startMs <= t.endMs && (!i || t.startMs === tokens[i - 1].endMs)));
  }
});

test('generation keeps signed numbers, quoted words, currency and visible space around ZWSP', () => {
  for (const text of ['−5', '-5', '$25', '«សួស្តី»', 'pay $25', 'a -5', '… “$25 today.”']) {
    assert.equal(joinTokens(tokenizeText(text)), text);
    const words = tokenizeText(text).map((t, i) => ({ text: t.normalized, startMs: i * 100, endMs: i * 100 + 80 }));
    assert.equal(segmentTimedTokens(direct(text, words).tokens, { mode: 'phrase' })[0].text, text);
  }
  for (const text of ['a \u200bB', 'a\u200b B']) assert.equal(joinTokens(tokenizeText(text)), 'a B');
});

test('canonical-equivalent tokens retain the untouched caption and its original UTF-16 offsets', () => {
  for (const forms of [['NFD', 'NFC'], ['NFC', 'NFD']] as const) {
    const source = 'Café'.normalize(forms[0]);
    const text = '🎵 «' + source + '» next';
    const tokens = direct('«' + 'Café'.normalize(forms[1]) + '» next', [
      { text: 'Café', startMs: 100, endMs: 400 }, { text: 'next', startMs: 410, endMs: 600 },
    ]).tokens.map((token, i) => i ? token : { ...token, text: 'Café'.normalize(forms[1]) + '»' });
    const caption = { id: 'nfd', text, startMs: 0, endMs: 900 };
    const timing = buildCaptionWordTimingForExactText(caption, tokens);
    assert.equal(timing?.text, text);
    assert.deepEqual(timing.words.map(w => text.slice(w.startOffset, w.endOffset)), [source + '»', 'next']);
    assert.equal(resolveCaptionWordTiming({ ...caption, wordTiming: timing }).state, 'ready');
    assert.equal(buildCaptionWordTimingForExactText(caption, [{ ...tokens[0], text: 'Cafe»' }, tokens[1]]), undefined);
  }
});

function windowWords(text: string, measured: string[]) {
  return mapHighlightWords({ id: 'cue', text, startMs: 0, endMs: 1000 },
    measured.map((word, i) => ({ text: word, line: 0, startFrame: i * 100, endFrame: i * 100 + 70, peak: 0.1, score: 0.03 })),
    { sampleCount: 16000, sampleRate: 16000, frameCount: 1000 });
}

test('generation and highlights share Khmer coeng, vowel-order and compound-vowel equivalences', () => {
  const display = ['ម្ដាយ', 'បាន', 'ក\u17c6\u17bb'];
  const measured = ['ម្តាយ', 'បាន', 'ក\u17bb\u17c6'];
  for (const [i, text] of display.entries()) assert.equal(normalizeForMatch(text), normalizeForMatch(measured[i]));
  assert.equal(normalizeForMatch('ក\u17b8\u17c1'), normalizeForMatch('ក\u17be'));
  assert.equal(direct(display.join(' '), measured.map((text, i) => ({ text, startMs: 100*i, endMs: 100*i+70 })))
    .diagnostics.meanAlignmentScore, 1);
  const result = windowWords(display.join(' '), measured);
  assert.equal(result.mappingFailure, false);
  assert.deepEqual(result.spans.map(span => span.word.startMs), [0, 100, 200]);
});

test('only complete unambiguous interior matches survive unrelated spelling changes', () => {
  const result = windowWords('hello បាន world', ['jello', 'បាន', 'worms']);
  assert.equal(result.mappingFailure, true);
  assert.deepEqual(result.spans.map(({ word }) => [word.startMs, word.endMs]), [[100, 170]]);
  assert.deepEqual(result.words.map(w => w.issue), ['text-mismatch', 'text-mismatch']);
  for (const [caption, words] of [
    ['xx same same yy', ['zz', 'same', 'zz']],
    ['xx one two yy', ['zz', 'two', 'one', 'zz']],
  ] as const) assert.equal(windowWords(caption, [...words]).spans.length, 0);
});

function bulk(captions: CaptionSegment[], capacity: number, candidatePayload = '') {
  const project = { captions, media: { filename: 'audio', originalName: 'audio', size: 12 } } as CaptionProject;
  const live = new Map<string, string>();
  const published: string[] = [], batches: number[] = [], adopted: number[] = [];
  let sequence = 0;
  const options: Parameters<typeof runWordHighlightPass>[0] = {
    intent: 'apply', signal: new AbortController().signal, ids: captions.map(c => c.id),
    arm: async () => 'epoch', waitForClean: async () => project, waitForJob: async () => true,
    prepare: async () => ({ mediaFingerprint: await highlightMediaFingerprint(project) }),
    candidates: async ids => ({ results: ids.map(id => {
      const key = String(++sequence);
      live.set(key, id);
      if (live.size > capacity) live.delete(live.keys().next().value!);
      return { status: 'candidate', id, preparedKey: key, basis: candidatePayload };
    }) }),
    publish: async (_, keys) => {
      const expired = keys.filter(key => !live.has(key));
      if (expired.length) throw new WordHighlightPublicationError('expired', 'WORD_HIGHLIGHT_PREPARED_EXPIRED', [], expired);
      batches.push(keys.length);
      published.push(...keys.map(k => live.get(k)!));
      return { project, applied: [] };
    },
    inPublicationLane: async run => { await run(result => adopted.push(result.publicationNumber ?? 1)); return true; },
    readReceipt: async () => assert.fail('unexpected receipt lookup'), readProject: async () => project,
    onProgress: () => {}, onHistoryRecovery: () => {}, onUnconfirmedPublication: () => {}, delay: async () => {},
    newRequestId: () => crypto.randomUUID(),
  };
  return { run: () => runWordHighlightPass(options), options, published, batches, adopted };
}

test('bulk Apply publishes all 5,001 candidates before eviction, with separate receipts and progress', async () => {
  const captions = Array.from({ length: 5001 }, (_, i) => ({ id: String(i), text: 'word', startMs: i*100, endMs: i*100+90 }));
  for (const [count, capacity] of [[5001, 256], [66, 100], [9, 3]]) {
    const pass = bulk(captions.slice(0, count), capacity);
    const result = await pass.run();
    assert.equal(result?.dispositions.size, count);
    assert.equal(result.publicationCount, pass.batches.length);
    assert.deepEqual(new Set(pass.published), new Set(captions.slice(0, count).map(c => c.id)));
    assert.equal(pass.published.length, count);
    assert.ok(Math.max(...pass.batches) <= capacity);
    assert.deepEqual(pass.adopted, pass.batches.map((_, i) => i + 1));
    if (count === 66) assert.deepEqual(pass.batches, [66]);
  }
});

test('payload size can split an ordinary Apply and later cancellation preserves earlier receipts', async () => {
  const cues = Array.from({ length: 130 }, (_, i) => ({ id: String(i), text: 'word', startMs: i * 100, endMs: i * 100 + 90 }));
  const large = bulk(cues, 130, 'x'.repeat(64 * 1024));
  assert.ok((await large.run())!.publicationCount > 1);
  assert.equal(large.published.length, cues.length);
  const cancelled = bulk(cues, 130, 'x'.repeat(64 * 1024));
  const controller = new AbortController();
  cancelled.options.signal = controller.signal;
  const publish = cancelled.options.publish;
  cancelled.options.publish = async (...args) => {
    const result = await publish(...args);
    controller.abort();
    return result;
  };
  assert.equal(await cancelled.run(), undefined);
  assert.deepEqual(cancelled.adopted, [1]);
  assert.ok(cancelled.published.length > 0 && cancelled.published.length < cues.length);
});

async function withWorker(script: string, run: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-worker-test-'));
  const fields = ['localTimingPython', 'localTimingWorker', 'localKfaEnabled', 'localWhisperFallbackEnabled', 'localWhisperBeamSize', 'cacheDir'] as const;
  const before = Object.fromEntries(fields.map(key => [key, config[key]]));
  try {
    const worker = path.join(root, 'fixture.py');
    await fs.writeFile(worker, 'from pathlib import Path\nimport json, sys, time\nroot = Path(__file__).parent\n' + script);
    const python = process.env.STHANG_TEST_PYTHON ?? ['python', 'python3'].find(command =>
      spawnSync(command, ['-I', '-c', 'pass'], { timeout: 15_000, windowsHide: true }).status === 0);
    assert.ok(python, 'Python is required for the timing transport test');
    Object.assign(config, { localTimingPython: python, localTimingWorker: worker, localKfaEnabled: true,
      localWhisperFallbackEnabled: true, cacheDir: path.join(root, 'cache') });
    await run(root);
  } finally {
    await closeLocalTimingWorker();
    Object.assign(config, before);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('a recovered KFA wins immediately and the cache follows the actual worker settings', async () => {
  await withWorker([
    'count = 0',
    'for line in sys.stdin:',
    '    request = json.loads(line)',
    '    count += 1',
    '    engine = "faster-whisper-local" if count == 1 or request["options"]["disableKfa"] else "kfa-local"',
    '    result = dict(engine=engine, model=str(count), directAlignment=engine=="kfa-local", words=[dict(text="word", startMs=10, endMs=80)])',
    '    print(json.dumps(dict(id=request["id"], ok=True, result=result)), flush=True)',
  ].join('\n'), async root => {
    const audio = path.join(root, 'audio.wav');
    await fs.writeFile(audio, 'fixture');
    const align = () => alignTimingLocally(audio, root, 'word', 'fixture');
    assert.equal((await align()).engine, 'faster-whisper-local');
    assert.equal((await align()).engine, 'kfa-local');
    assert.equal((await align()).model, '2');
    const previous = localTimingCacheSettings();
    config.localWhisperBeamSize++;
    assert.notDeepEqual(localTimingCacheSettings(), previous);
    assert.equal((await align()).model, '3');
    config.localKfaEnabled = false;
    assert.equal((await align()).model, '4');
    assert.equal((await align()).model, '4');
  });
});

test('queued daemon work receives its own execution deadline and a hung one-shot is terminated', async t => {
  const timeouts: Array<() => void> = [];
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 600_000) timeouts.push(callback);
    return original(callback, ms, ...args);
  });
  async function waitFor(file: string) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await fs.stat(file).then(() => true, () => false)) return;
      await delay(10);
    }
    assert.fail('fixture did not reach its synchronization point');
  }
  await withWorker([
    'if "--server" in sys.argv:',
    '    for line in sys.stdin:',
    '        request = json.loads(line)',
    '        if request["action"] == "align": break',
    '        (root / "started").touch()',
    '        while not (root / "continue").exists(): time.sleep(.01)',
    '        print(json.dumps(dict(id=request["id"], ok=True, result=True)), flush=True)',
    'else:',
    '    (root / "cli").touch()',
    '    time.sleep(15)',
  ].join('\n'), async root => {
    const first = prewarmLocalTiming(), second = prewarmLocalTiming();
    try {
      await waitFor(path.join(root, 'started'));
      assert.equal(timeouts.length, 1);
    } finally {
      await fs.writeFile(path.join(root, 'continue'), '');
      assert.deepEqual(await Promise.all([first, second]), [true, true]);
    }
    assert.equal(timeouts.length, 2);
    const audio = path.join(root, 'audio.wav');
    await fs.writeFile(audio, 'fixture');
    const failed = assert.rejects(alignTimingLocally(audio, root, 'word', 'fixture'), /timed out/);
    await waitFor(path.join(root, 'cli'));
    assert.equal(timeouts.length, 4);
    timeouts.at(-1)!();
    await failed;
  });
});
