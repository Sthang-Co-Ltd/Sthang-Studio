import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { stripTypeScriptTypes } from 'node:module';

// An isolated blank page runs the exact production DSP helpers. No application
// service, credentials, React rendering, network, or installed Studio is used.
const args = process.argv.slice(2);
const [revision, pcmPath] = args;
if (args.length > 2 || !/^[a-f0-9]{7,40}$/i.test(revision ?? '')) throw new Error('Expected <baseline-commit> [16kHz-mono-float32.pcm].');
const baseline = execFileSync('git', ['rev-parse', '--verify', revision + '^{commit}'], { encoding: 'utf8' }).trim();
const pcm = pcmPath ? await readFile(pcmPath).catch(() => { throw new Error('Could not read the supplied PCM file.'); }) : undefined;
if (pcm) assert.ok(pcm.length > 0 && pcm.length % 4 === 0);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route('**/*', route => route.abort());
  const arms = [];
  for (const arm of ['before', 'after']) {
    const modules = [], hashes = [];
    for (const file of ['apps/web/src/audio/peaks.ts', 'apps/web/src/audio/spectrum.ts']) {
      const source = arm === 'before' ? execFileSync('git', ['show', baseline + ':' + file], { encoding: 'utf8' }) : await readFile(file, 'utf8');
      hashes.push(createHash('sha256').update(source).digest('hex'));
      const outputText = stripTypeScriptTypes(source);
      modules.push('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
    }
    arms.push({ arm, modules, hashes });
  }
  const result = await page.evaluate(async ({ arms, raw }) => {
    const samples = raw ? new Float32Array(Uint8Array.from(atob(raw), c => c.charCodeAt(0)).buffer)
      : Float32Array.from({ length: 300 * 16000 }, (_, i) => Math.sin(i * 0.017) * Math.cos(i * 0.31));
    const candidates = await Promise.all(arms.map(async ({ modules }) => ({
      peaks: (await import(modules[0])).buildWaveformPeaks as typeof import('../apps/web/src/audio/peaks.js').buildWaveformPeaks,
      spectrum: (await import(modules[1])).computeSpectrum as typeof import('../apps/web/src/audio/spectrum.js').computeSpectrum,
      peakMs: [] as number[], spectrumMs: [] as number[],
    })));
    for (let i = 0; i < 10; i++) {
      let expected: Float32Array[] | undefined;
      for (const c of i % 2 ? [...candidates].reverse() : candidates) {
        const start = performance.now();
        const peaks = await c.peaks(samples);
        const middle = performance.now();
        const spectrum = c.spectrum(samples);
        const end = performance.now();
        if (i > 0) { c.peakMs.push(middle - start); c.spectrumMs.push(end - middle); }
        const arrays = [spectrum.values, ...peaks!.levels.flatMap(l => [l.min, l.max])];
        if (expected && (expected.length !== arrays.length || arrays.some((array, j) =>
          array.length !== expected![j].length || !array.every((v, k) => Object.is(v, expected![j][k]))))) throw new Error('DSP results differ');
        expected = arrays;
      }
    }
    return candidates.map(({ peakMs, spectrumMs }) => ({ peakMs, spectrumMs }));
  }, { arms, raw: pcm?.toString('base64') });
  console.log(JSON.stringify({ baseline, chromium: browser.version(), seconds: pcm ? pcm.length / 64000 : 300,
    pcmSha256: pcm && createHash('sha256').update(pcm).digest('hex'),
    arms: arms.map(({ arm, hashes }, i) => ({ arm, hashes, ...result[i] })) }));
} finally {
  await browser.close();
}
