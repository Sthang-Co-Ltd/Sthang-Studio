import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CaptionProject, CaptionSegment, TimedToken } from '@kcs/shared';
import { hydrateCaptionWordTimings } from '../packages/shared/src/word-timing.js';
import { alignGeminiToTiming } from '../apps/server/src/services/alignment.js';
import type { TimingResult } from '../apps/server/src/services/timing-types.js';
import { tokenizeText } from '../apps/server/src/services/tokenizer.js';
import { computeSpectrum } from '../apps/web/src/audio/spectrum.js';

// No services or model calls. Optional arguments supply already decoded mono
// float32 PCM at 16 kHz, matching transcript text, and Studio worker timing JSON.
const args = process.argv.slice(2);
if (args.length !== 0 && args.length !== 3) throw new Error('Expected either no arguments or <pcm.f32> <text.txt> <timing.json>.');
async function readRecording([pcmPath, textPath, timingPath]: string[]) {
  const [raw, text, json] = await Promise.all([
    readFile(pcmPath), readFile(textPath, 'utf8'), readFile(timingPath, 'utf8'),
  ]).catch(() => { throw new Error('Could not read the supplied PCM, transcript or timing file.'); });
  if (!raw.length || raw.length % 4) throw new Error('Expected nonempty mono Float32 PCM.');
  let timing: TimingResult;
  try {
    timing = JSON.parse(json);
  } catch {
    // Native parse errors can quote private transcript content.
    throw new Error('The supplied timing file must contain valid JSON.');
  }
  if (!text.trim() || timing?.engine !== 'kfa-local' || !Array.isArray(timing.words) || !timing.words.length
    || !timing.words.every(word => typeof word?.text === 'string' && Number.isFinite(word.startMs) && Number.isFinite(word.endMs))) {
    throw new Error('Expected transcript text and a KFA timing result with measured words.');
  }
  return { samples: new Float32Array(Uint8Array.from(raw).buffer), text: text.trim(), timing };
}
const recording = args.length ? await readRecording(args) : undefined;
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function measure<T>(name: string, operation: () => T, fingerprint: (value: T) => string) {
  const expected = fingerprint(operation());
  const samplesMs = Array.from({ length: 9 }, () => {
    const start = performance.now();
    const actual = operation();
    const elapsed = performance.now() - start;
    assert.equal(fingerprint(actual), expected);
    return elapsed;
  }).sort((a, b) => a - b);
  console.log(JSON.stringify({ name, node: process.version, samplesMs, medianMs: samplesMs[4], p95Ms: samplesMs[8], outputSha256: expected }));
}

function alignment(name: string, text: string, timing: TimingResult, durationMs: number) {
  measure(name, () => alignGeminiToTiming(text, timing, durationMs), ({ tokens, ...other }) =>
    hash(JSON.stringify({ ...other, tokens: tokens.map(({ id: _generatedId, ...token }) => token) })));
}
function spectrum(name: string, pcm: Float32Array) {
  measure(name, () => computeSpectrum(pcm), ({ values }) => hash(new Uint8Array(values.buffer)));
}

const phrase = 'សួស្តី នេះជា Khmer caption លេខ ១២៣ Studio';
const text = Array.from({ length: 8 }, () => phrase).join(' ');
const words = tokenizeText(text).map((token, i) => ({ text: token.text, startMs: i * 300, endMs: i * 300 + 270 }));
const timing: TimingResult = { engine: 'kfa-local', directAlignment: true, provider: 'local', model: 'fixture', transcript: text, words };
alignment('mixed-script exact', text, timing, words.length * 300);
alignment('mixed-script gaps and substitution', text, { ...timing, words: words.filter((_, i) => i % 19 !== 7)
  .map((word, i) => i % 23 === 5 ? { ...word, text: 'edited' } : word) }, words.length * 300);
const numbered = Array.from({ length: 96 }, (_, i) => 'caption' + (i * 173 % 997));
const displaced = [...numbered.slice(12), ...numbered.slice(0, 12)];
alignment('96 distinct words with displaced ASR passage', numbered.join(' '), {
  ...timing, engine: 'faster-whisper-local', directAlignment: false, transcript: displaced.join(' '),
  words: displaced.map((word, i) => ({ text: word, startMs: i * 300, endMs: i * 300 + 270 })),
}, numbered.length * 300);
const pcm = Float32Array.from({ length: 30 * 16_000 }, (_, i) => 0.75 * Math.sin(i * 0.19) + 0.25 * Math.sin(i * 0.043));
spectrum('synthetic spectrum 320x28', pcm);

for (const size of [250, 1500]) {
  const captions: CaptionSegment[] = [], tokens: TimedToken[] = [];
  for (let i = 0; i < size; i++) {
    const parts = ['ខ្មែរ', 'Studio', String(i)];
    captions.push({ id: String(i), startMs: i * 1500, endMs: i * 1500 + 1250, text: parts.join(' ') });
    parts.forEach((word, j) => tokens.push({ id: String(tokens.length), text: word, spaceBefore: j > 0,
      startMs: i * 1500 + j * 450, endMs: i * 1500 + j * 450 + 350, timingSource: 'stt' }));
  }
  const project: CaptionProject = { id: 'bench', title: 'Synthetic', createdAt: '', updatedAt: '', mode: 'phrase',
    media: { filename: '', originalName: '', url: '', mimeType: '', size: 0 },
    transcript: { language: 'km', fullText: captions.map(c => c.text).join(' '), segments: captions, tokens }, captions };
  measure('legacy hydration ' + size, () => hydrateCaptionWordTimings(project), (result) => {
    assert.equal(result.captions.filter(c => c.wordTiming).length, size);
    return hash(JSON.stringify(result.captions));
  });
}

if (recording) {
  const { samples, text, timing } = recording;
  alignment('recorded Khmer post-KFA alignment', text, timing, Math.round(samples.length / 16));
  spectrum('recorded Khmer spectrum 320x28', samples);
}
