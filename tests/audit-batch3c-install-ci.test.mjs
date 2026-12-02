import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('ordinary PR workflow commands cover every tracked Node test file', async () => {
  const { scripts } = JSON.parse(await fs.readFile('package.json', 'utf8'));
  const covered = new Set();
  const expanded = new Set();
  function inspect(command) {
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

test('Windows launcher defers to live activation and starts local services without an update trust root', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-launcher-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'updates', 'node_modules/typescript/bin', '.venv/Scripts', 'apps/server']) {
    await fs.mkdir(path.join(root, dir), { recursive: true });
  }
  for (const name of ['launch-studio.ps1', 'update-runtime.mjs', 'web-runtime-identity.mjs', 'update-protocol.mjs']) {
    await fs.copyFile(path.join('scripts', name), path.join(root, 'scripts', name));
  }
  for (const name of ['node_modules/typescript/bin/tsc', '.venv/Scripts/python.exe', 'apps/server/.env']) {
    await fs.writeFile(path.join(root, name), '');
  }
  await fs.writeFile(path.join(root, 'scripts/windows-managed-runtime.ps1'), 'function Get-StudioManagedNode { return $env:STUDIO_TEST_NODE }');
  await fs.writeFile(path.join(root, 'scripts/dev.mjs'), "import fs from 'node:fs'; fs.writeFileSync('service-started', 'yes');");
  const started = path.join(root, 'service-started');
  const marker = path.join(root, 'updates/transaction.json');
  const launch = () => spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/launch-studio.ps1'),
  ], {
    env: { ...process.env, STUDIO_TEST_NODE: process.execPath, LOCALAPPDATA: root, STHANG_STUDIO_UPDATE_ACTIVATION: '' },
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  const activating = JSON.stringify({ status: 'activating', ownerPid: process.pid, previous: null });
  await fs.writeFile(marker, activating);
  const busy = launch();
  assert.equal(busy.status, 42);
  assert.match(busy.stdout, /applying an update/i);
  assert.equal(await fs.readFile(marker, 'utf8'), activating);
  await assert.rejects(fs.access(started), { code: 'ENOENT' });

  await fs.unlink(marker);
  const offline = launch();
  assert.equal(offline.status, 0);
  assert.match(offline.stdout, /automatic updates are disabled/i);
  assert.equal(await fs.readFile(started, 'utf8'), 'yes');
});
