import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  discoverSpecFiles, estimateShardSeconds, planShards, weightsFromReports,
} from '../scripts/plan-browser-shards.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = discoverSpecFiles(root);
const weights = JSON.parse(readFileSync(path.join(root, 'config', 'browser-shard-weights.json'), 'utf8'));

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

test('the verification CLI checks matching, missing, and extra file suites', t => {
  const [planned] = planShards(files, weights, 10);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'studio-browser-shard-test-'));
  const reportPath = path.join(temporary, 'report.json');
  t.after(() => {
    unlinkSync(reportPath);
    rmdirSync(temporary);
  });
  const suites = planned.map(file => ({
    file: path.posix.relative('tests/browser', file),
    specs: [{ tests: [{ status: 'skipped', expectedStatus: 'skipped', results: [] }] }],
  }));
  const verify = suites => {
    writeFileSync(reportPath, JSON.stringify({ suites }));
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
