import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import test from 'node:test';
import { nodeSuiteCommands } from '../scripts/ci/node-suites.mjs';

// This must run in a fresh checkout, before npm ci or any native setup.
test('ordinary PR workflow commands cover every tracked Node test file', async () => {
  const { scripts } = JSON.parse(await fs.readFile('package.json', 'utf8'));
  const covered = new Set();
  const expanded = new Set();
  function inspect(command) {
    for (const [, names] of command.matchAll(/\bnode scripts\/ci\/node-suites\.mjs ([\w: -]+)/g)) {
      for (const args of nodeSuiteCommands(scripts, names.trim().split(/\s+/))) inspect(args.join(' '));
    }
    for (const [file] of command.matchAll(/tests\/[\w./-]+\.(?:mjs|mts|ts)\b/g)) covered.add(file);
    for (const [, script] of command.matchAll(/\bnpm run ([\w:-]+)/g)) {
      if (expanded.has(script)) continue;
      assert.ok(scripts[script], 'Missing npm script ' + script);
      expanded.add(script);
      inspect(scripts[script]);
    }
  }
  for (const name of ['ci', 'caption-rendering']) {
    const workflow = await fs.readFile('.github/workflows/' + name + '.yml', 'utf8');
    assert.match(workflow, /^  pull_request:/m);
    for (const [, command] of workflow.matchAll(/^\s+run: (.+)$/gm)) inspect(command);
  }
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'tests'], { encoding: 'utf8' })
    .split('\0').filter((file) => /\.test\.(?:[cm]?[jt]s)$/.test(file) || file === 'tests/khmer-catalog-coverage.ts');
  assert.ok(tracked.length > 0);
  assert.deepEqual(tracked.filter((file) => !covered.has(file)), []);
});

test('CI batches retain each suite file, Node flags and the Python check in order', async () => {
  const { scripts } = JSON.parse(await fs.readFile('package.json', 'utf8'));
  const prefix = 'npm run build --workspace @kcs/shared && node scripts/ci/node-suites.mjs ';
  const core = scripts['test:ci:core'];
  assert.ok(core.startsWith(prefix));
  const names = core.slice(prefix.length).split(' ');
  const expected = names.flatMap(name => scripts[name].split(' && ')).flatMap(command => {
    if (command === 'npm run build --workspace @kcs/shared') return [];
    if (command === 'npm run test:timing-cache') return [scripts['test:timing-cache']];
    const [node, files] = command.split(' --test ');
    return files.split(' ').map(file => node + ' --test ' + file);
  });
  const actual = nodeSuiteCommands(scripts, names).flatMap(args => {
    const split = args.indexOf('--test') + 1;
    if (!split) return ['node ' + args.join(' ')];
    return args.slice(split).map(file => ['node', ...args.slice(0, split), file].join(' '));
  });
  assert.deepEqual(actual, expected);
});

test('CI rejects a missing suite, an unsupported command or flags, and duplicate test files', () => {
  const example = 'node --test tests/sample.test.mjs';
  const compile = command => nodeSuiteCommands({ 'test:sample': command }, ['test:sample']);
  assert.throws(() => compile(undefined), /Unknown/);
  assert.throws(() => compile('npm run setup && ' + example), /Unsupported/);
  assert.throws(() => compile(example + ' --test-only'), /Invalid/);
  assert.throws(() => compile(example + ' && ' + example), /duplicate/);
});
