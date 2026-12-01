import assert from 'node:assert/strict';
import test from 'node:test';
import { computeSpectrum } from '../apps/web/src/audio/spectrum.js';

// Direct windowed DFT, including the original Float32 write before normalization.
function direct(pcm: Float32Array, columns: number, bands: number) {
  const result = new Float32Array(columns * bands);
  let maximum = 0;
  for (let x = 0; x < columns; x++) {
    const start = Math.max(0, Math.min(pcm.length - 192, Math.floor((x + 0.5) / columns * pcm.length) - 96));
    for (let y = 0; y < bands; y++) {
      const bin = 1 + Math.floor((y / Math.max(1, bands - 1)) ** 1.55 * 71);
      let re = 0, im = 0;
      for (let n = 0; n < 192; n++) {
        const sample = (pcm[start + n] || 0) * (0.5 - 0.5 * Math.cos(2 * Math.PI * n / 191));
        re += sample * Math.cos(2 * Math.PI * bin * n / 192);
        im -= sample * Math.sin(2 * Math.PI * bin * n / 192);
      }
      const value = Math.log1p(Math.sqrt(re * re + im * im));
      maximum = Math.max(maximum, value);
      result[x * bands + y] = value;
    }
  }
  if (maximum > 0) for (let i = 0; i < result.length; i++) result[i] /= maximum;
  return result;
}
test('spectrum coefficients preserve every Float32 bit across clipped, silent and full windows', () => {
  for (const length of [0, 1, 191, 192, 193, 16_000]) {
    const pcm = Float32Array.from({ length }, (_, i) => i % 29 ? Math.sin(i * 7.17) : NaN);
    for (const [columns, bands] of [[0, 1], [1, 0], [1, 1], [13, 28], [3, 90], [1, 513]]) {
      assert.deepEqual(computeSpectrum(pcm, columns, bands), { values: direct(pcm, columns, bands), columns, bands });
    }
  }
});

test('coefficient preparation stays bounded by the 72 useful DFT bins', () => {
  const original = Math.cos;
  let calls = 0;
  try {
    Math.cos = angle => { calls++; return original(angle); };
    computeSpectrum(Float32Array.of(0.25), 1, 1024);
    assert.ok(calls <= 192 * (1 + 72), 'one Hann window and at most one cosine kernel per bin');
  } finally {
    Math.cos = original;
  }
});
