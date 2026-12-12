import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  calibratedWeights, discoverSpecFiles, estimateShardSeconds, planShards, verifyReport, weightsFromReports,
} from '../scripts/plan-browser-shards.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = discoverSpecFiles(root);
const weights = JSON.parse(readFileSync(path.join(root, 'config', 'browser-shard-weights.json'), 'utf8'));

test('the plain Node launcher only prepares a long source for an explicit multi-file shard', async () => {
  const { startLongPreviewSource } = await import('./browser/long-preview-source.mts');
  const media = 'tests/browser/media-preview-native.spec.mts';
  const other = 'tests/browser/other.spec.mts';
  for (const args of [[], [other], [media], [media, other, '--list']]) {
    const env = { STHANG_BROWSER_LONG_INPUT: '1' };
    assert.equal(startLongPreviewSource(args, env), undefined);
    assert.equal(env.STHANG_BROWSER_LONG_INPUT, undefined);
  }
  assert.throws(() => startLongPreviewSource([media, other], {}), /isolated|explicit|port/i);
});

test('discovery rejects a spec path that cannot be a single shard filter', t => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'studio-browser-shard-test-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const browser = path.join(temporary, 'tests', 'browser');
  mkdirSync(browser, { recursive: true });
  writeFileSync(path.join(browser, 'contains space.spec.mts'), '');
  assert.throws(() => discoverSpecFiles(temporary), /Unsupported browser spec path: "tests\/browser\/contains space\.spec\.mts"/);
});

test('each plan from one to sixteen shards covers every file exactly once', () => {
  for (let total = 1; total <= 16; total++) {
    const plan = planShards(files, weights, total);
    assert.equal(plan.length, total);
    assert.ok(plan.every(shard => shard.length > 0));
    assert.deepEqual(plan.flat().sort(), files);
    assert.deepEqual(plan, planShards([...files].reverse(), weights, total));
  }
  assert.throws(() => planShards(files, weights, 0), /positive integer/);
  assert.throws(() => planShards(files, weights, files.length + 1), /empty shard/);
});

test('a missing file weight uses the median and ties use path and shard order', () => {
  const known = { heavy: 10, light: 2 };
  assert.equal(estimateShardSeconds(['unweighted'], known), 6);
  assert.deepEqual(planShards(['unweighted', 'light', 'heavy', 'also-unweighted'], known, 2), [
    ['heavy', 'light'], ['also-unweighted', 'unweighted'],
  ]);
});

test('ten shards are estimated to take at most 650 seconds of tests apiece', () => {
  const estimated = planShards(files, weights, 10).map(shard => estimateShardSeconds(shard, weights));
  assert.ok(Math.max(...estimated) <= 650, `Estimated shard seconds: ${estimated.join(', ')}`);
});

test('the hosted matrix covers every spec once with less than seven minutes of estimated tests per job', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/caption-rendering.yml'), 'utf8');
  const indices = JSON.parse(workflow.match(/^\s+shard: (\[.+\])$/m)[1]);
  assert.deepEqual(indices, Array.from({ length: indices.length }, (_, i) => i + 1));
  assert.match(workflow, /SHARD_TOTAL: \$\{\{ strategy\.job-total \}\}/);
  assert.equal(workflow.match(/--shard "\$SHARD_INDEX" --total "\$SHARD_TOTAL"/g)?.length, 2);
  const shards = planShards(files, weights, indices.length);
  assert.deepEqual(shards.flat().sort(), files);
  assert.ok(Math.max(...shards.map(shard => estimateShardSeconds(shard, weights))) < 420);
});

test('report weights include time before each file and combine repeated file groups', () => {
  const startTime = '2026-12-10T02:00:00.000Z';
  const at = (start, duration) => ({ startTime: new Date(Date.parse(startTime) + start).toISOString(), duration });
  const suite = (file, results) => ({ file, suites: [{ specs: [{ tests: [{ results }] }] }] });
  const reports = [
    { stats: { startTime }, suites: [
      suite('a.spec.mts', [at(6800, 300), at(3000, 1000), at(4100, 400)]),
      suite('b.spec.mts', [at(5500, 700)]),
      suite('removed.spec.mts', [at(7500, 500)]),
    ] },
    { stats: { startTime }, suites: [suite('a.spec.mts', [at(400, 150)])] },
  ];
  const weights = weightsFromReports(['tests/browser/b.spec.mts', 'tests/browser/a.spec.mts'], reports);
  assert.deepEqual(Object.entries(weights), [['tests/browser/a.spec.mts', 6], ['tests/browser/b.spec.mts', 1.7]]);
});

function passingSuite(file, duration = 1000) {
  const result = { status: 'passed', startTime: '2026-12-10T02:00:00.000Z', duration };
  return { file, specs: [{ tests: [{ status: 'expected', expectedStatus: 'passed', results: [result] }] }] };
}

function report(suites) {
  return {
    stats: { startTime: '2026-12-10T02:00:00.000Z', expected: suites.length, skipped: 0, unexpected: 0, flaky: 0 },
    suites, errors: [],
  };
}

test('a single-worker report attributes setup and teardown to the spec that ran them', () => {
  const files = ['tests/browser/a.spec.mts', 'tests/browser/b.spec.mts'];
  const a = passingSuite('a.spec.mts');
  const b = passingSuite('b.spec.mts');
  b.specs[0].tests[0].results[0].startTime = '2026-12-10T02:00:07.000Z';
  const timed = report([a, b]);
  timed.stats.duration = 11_000;
  assert.deepEqual(calibratedWeights(files, [timed]), { [files[0]]: 7, [files[1]]: 4 });
  assert.throws(() => calibratedWeights(files, [{ ...timed, config: { workers: 2 } }]), /single-worker/);
});

test('verification rejects duplicate, skipped, unexecuted, failed and inconsistent browser results', () => {
  const planned = ['tests/browser/a.spec.mts'];
  const suite = passingSuite('a.spec.mts');
  verifyReport(report([{ file: suite.file, suites: [suite] }]), planned);
  assert.throws(() => verifyReport(report([suite, suite]), planned), /Duplicate/);
  assert.throws(() => verifyReport(report([{ file: suite.file }]), planned), /Incomplete/);
  for (const replacement of [
    { status: 'skipped', expectedStatus: 'skipped', results: [] },
    { results: [] }, { results: [{ status: 'failed' }] },
    { results: [{ status: 'failed' }, { status: 'passed' }] },
  ]) {
    const changed = passingSuite(suite.file);
    Object.assign(changed.specs[0].tests[0], replacement);
    assert.throws(() => verifyReport(report([changed]), planned), /Incomplete/);
  }
  const wrongTotals = report([suite]);
  wrongTotals.stats.expected++;
  assert.throws(() => verifyReport(wrongTotals, planned), /totals/);
});

test('weight updates use per-file medians and reject partial or failed samples', () => {
  const files = ['tests/browser/a.spec.mts', 'tests/browser/b.spec.mts'];
  const batches = [2, 100, 3].flatMap(seconds => [
    report([passingSuite('a.spec.mts', 1000 * seconds)]),
    report([passingSuite('b.spec.mts', 500)]),
  ]);
  assert.deepEqual(calibratedWeights(files, batches), { [files[0]]: 3, [files[1]]: 0.5 });
  assert.throws(() => calibratedWeights(files, batches.slice(1)), /complete browser runs/);
  assert.throws(() => calibratedWeights(files, [report([passingSuite('extra.spec.mts')])]), /Unexpected/);
  batches[0].stats.unexpected = 1;
  assert.throws(() => calibratedWeights(files, batches), /totals/);
  assert.throws(() => planShards(files, { [files[0]]: -1 }, 2), /non-negative/);
});

test('the verification CLI checks matching, missing, and extra file suites', t => {
  const [planned] = planShards(files, weights, 10);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'studio-browser-shard-test-'));
  const reportPath = path.join(temporary, 'report.json');
  t.after(() => {
    unlinkSync(reportPath);
    rmdirSync(temporary);
  });
  const suites = planned.map(file => passingSuite(path.posix.relative('tests/browser', file)));
  const verify = suites => {
    writeFileSync(reportPath, JSON.stringify(report(suites)));
    return spawnSync(process.execPath, ['scripts/plan-browser-shards.mjs', '--verify-report', reportPath,
      '--shard', '1', '--total', '10'], { cwd: root, encoding: 'utf8' });
  };
  const matching = verify(suites);
  assert.equal(matching.status, 0, matching.stderr);
  const missing = verify(suites.slice(1));
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes(`Missing files: ${planned[0]}`));
  const extra = verify([...suites, { file: 'extra.spec.mts', specs: [] }]);
  assert.equal(extra.status, 1);
  assert.ok(extra.stderr.includes('Extra files: tests/browser/extra.spec.mts'));
});
