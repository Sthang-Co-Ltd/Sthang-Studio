import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const browserDir = 'tests/browser';
const weightsPath = path.join(root, 'config', 'browser-shard-weights.json');
// Playwright's default testMatch with this config's explicit testDir.
const testFile = /\.(spec|test)\.[cm]?[jt]sx?$/i;
const specPath = /^tests\/browser\/[A-Za-z0-9][A-Za-z0-9._/-]*\.spec\.mts$/;

export function discoverSpecFiles(root) {
  const files = [];
  function visit(dir) {
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory() && entry.name !== 'node_modules') visit(relative);
      if (entry.isFile() && testFile.test(entry.name)) {
        if (!specPath.test(relative)) throw new Error(`Unsupported browser spec path: ${JSON.stringify(relative)}.`);
        files.push(relative);
      }
    }
  }
  visit(browserDir);
  return files.sort();
}

function weightLookup(weights) {
  const known = Object.values(weights).sort((a, b) => a - b);
  const middle = Math.floor(known.length / 2);
  const median = known.length ? (known[middle] + known[Math.floor((known.length - 1) / 2)]) / 2 : 0;
  return file => Object.hasOwn(weights, file) ? weights[file] : median;
}

export function estimateShardSeconds(files, weights) {
  const weightOf = weightLookup(weights);
  return files.reduce((total, file) => total + weightOf(file), 0);
}

export function planShards(files, weights, total) {
  if (!Number.isInteger(total) || total < 1) throw new Error('Shard total must be a positive integer.');
  if (total > files.length) throw new Error('The plan would contain an empty shard.');

  const weightOf = weightLookup(weights);
  const ordered = [...files].sort().map(file => ({ file, weight: weightOf(file) }));
  ordered.sort((a, b) => b.weight - a.weight);

  const shards = Array.from({ length: total }, () => ({ files: [], weight: 0 }));
  for (const { file, weight } of ordered) {
    let lightest = shards[0];
    for (const shard of shards) {
      if (shard.weight < lightest.weight) lightest = shard;
    }
    lightest.files.push(file);
    lightest.weight += weight;
  }
  if (shards.some(shard => !shard.files.length)) throw new Error('The plan would contain an empty shard.');
  return shards.map(shard => shard.files);
}

function reportFile(suite) {
  // File suites in Playwright JSON are relative to the configured test directory.
  return path.posix.join(browserDir, suite.file.replaceAll('\\', '/'));
}

function* suiteResults(suite) {
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests) yield* test.results;
  }
  for (const child of suite.suites ?? []) yield* suiteResults(child);
}

export function weightsFromReports(files, reports) {
  const milliseconds = new Map();
  for (const report of reports) {
    let previousEnd = Date.parse(report.stats?.startTime);
    if (!Number.isFinite(previousEnd)) throw new Error('Report is missing a valid stats.startTime.');
    const results = [];
    for (const suite of report.suites) {
      const file = reportFile(suite);
      for (const result of suiteResults(suite)) {
        const start = Date.parse(result.startTime);
        if (!Number.isFinite(start) || !Number.isFinite(result.duration) || result.duration < 0) {
          throw new Error(`Report is missing valid result timing for ${file}.`);
        }
        results.push({ file, start, end: start + result.duration });
      }
    }
    results.sort((a, b) => a.start - b.start);
    for (const [index, result] of results.entries()) {
      if (results[index + 1]?.file === result.file) continue;
      // Include time between files, such as the next file's beforeAll hooks.
      const elapsed = result.end - previousEnd;
      milliseconds.set(result.file, (milliseconds.get(result.file) ?? 0) + elapsed);
      previousEnd = result.end;
    }
  }
  return Object.fromEntries([...files].sort().filter(file => milliseconds.has(file))
    .map(file => [file, Math.round(milliseconds.get(file) / 100) / 10]));
}

export function verifyReport(report, planned) {
  // Playwright lists selected tests in their file suites even when results are
  // empty or skipped. A file absent from the report cannot satisfy the plan.
  const reported = new Set(report.suites.map(reportFile));
  const expected = new Set(planned);
  const missing = planned.filter(file => !reported.has(file)).sort();
  const extra = [...reported].filter(file => !expected.has(file)).sort();
  if (missing.length || extra.length) {
    throw new Error(`Browser report does not match the plan. Missing files: ${missing.join(', ') || 'none'}. Extra files: ${extra.join(', ') || 'none'}.`);
  }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function main() {
  const { values, positionals } = parseArgs({
    options: {
      shard: { type: 'string' },
      total: { type: 'string' },
      'update-weights': { type: 'boolean' },
      'verify-report': { type: 'string' },
    },
    allowPositionals: true,
  });
  const files = discoverSpecFiles(root);
  const report = values['verify-report'];
  if (values['update-weights']) {
    if (!positionals.length || values.shard || values.total || report) {
      throw new Error('Use --update-weights <report.json...> by itself.');
    }
    const weights = weightsFromReports(files, positionals.map(readJson));
    writeFileSync(weightsPath, `${JSON.stringify(weights, null, 2)}\n`);
    return;
  }

  const shard = Number(values.shard);
  const total = Number(values.total);
  if (positionals.length || !Number.isInteger(shard) || !Number.isInteger(total) || shard < 1 || shard > total) {
    throw new Error('Use --shard N --total K with 1 <= N <= K.');
  }
  const weights = readJson(weightsPath);
  const planned = planShards(files, weights, total)[shard - 1];
  if (report !== undefined) {
    verifyReport(readJson(report), planned);
    return;
  }

  console.error(`Browser shard ${shard}/${total}: ${planned.length} files, ${estimateShardSeconds(planned, weights).toFixed(1)} s estimated.`);
  const unweighted = planned.filter(file => !Object.hasOwn(weights, file));
  if (unweighted.length) console.error(`Files using the median weight: ${unweighted.join(', ')}`);
  console.log(planned.join(' '));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
