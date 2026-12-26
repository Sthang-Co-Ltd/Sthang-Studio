import assert from 'node:assert/strict';
import { execFile, fork, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activateWithRollback, recoverInterruptedActivation } from '../scripts/update-runtime.mjs';

async function manualInstallFixture(profile) {
  const source = path.join(profile, 'package');
  for (const dir of ['apps', 'packages', 'local-timing', 'scripts', 'config']) await fs.mkdir(path.join(source, dir), { recursive: true });
  for (const file of ['INSTALL-NEW-PC.bat', 'scripts/install-new-pc.ps1', 'setup-windows.bat',
    'setup-local-timing-windows.bat', 'run-windows.bat', 'package.json', 'package-lock.json', '.env.example']) {
    await fs.writeFile(path.join(source, file), 'fixture');
  }
  return () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.resolve('scripts/install-release-package.ps1'), '-SourceRoot', source],
  { env: { ...process.env, LOCALAPPDATA: profile }, encoding: 'utf8', timeout: 20_000, windowsHide: true });
}

test('Windows launcher defers to live activation and starts local services without an update trust root', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-launcher-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const root = path.join(profile, 'Sthang Studio', 'app');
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
  const launch = () => new Promise((resolve) => execFile('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/launch-studio.ps1'),
  ], {
    env: { ...process.env, STUDIO_TEST_NODE: process.execPath, LOCALAPPDATA: profile, STHANG_STUDIO_UPDATE_ACTIVATION: '' },
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  }, (error, stdout) => resolve({ status: error ? error.code : 0, stdout })));

  const manualInstall = await manualInstallFixture(profile);
  const active = path.join(root, 'updates/active.json');
  const pending = path.join(root, 'updates/pending-install.json');
  const target = { version: '1.2.3', manifestDigest: 'd'.repeat(64), relativePath: 'versions/1.2.3' };
  await fs.writeFile(pending, 'pending offer');
  await activateWithRollback({
    installRoot: root, target,
    launch: async () => Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null }),
    healthCheck: async () => {
      const journal = await fs.readFile(marker);
      const pointer = await fs.readFile(active);
      for (const busy of await Promise.all([launch(), launch()])) {
        assert.equal(busy.status, 42);
        assert.match(busy.stdout, /installation or update is in progress/i);
      }
      const install = manualInstall();
      assert.equal(install.status, 1);
      assert.match(install.stdout, /another Studio installation or update is running/i);
      assert.deepEqual(await fs.readFile(marker), journal);
      assert.deepEqual(await fs.readFile(active), pointer);
      assert.equal(await fs.readFile(pending, 'utf8'), 'pending offer');
      assert.equal(await fs.readFile(path.join(root, 'scripts/dev.mjs'), 'utf8'), "import fs from 'node:fs'; fs.writeFileSync('service-started', 'yes');");
      await assert.rejects(fs.access(started), { code: 'ENOENT' });
      return true;
    },
    stop: async () => {},
  });
  const selected = JSON.parse(await fs.readFile(active));
  await fs.writeFile(active, JSON.stringify({ schemaVersion: 1, ...target, activatedAt: selected.activatedAt }));
  await fs.writeFile(marker, JSON.stringify({ status: 'activating', ownerPid: process.pid,
    startedAt: selected.activatedAt, previous: null, target }));
  const offline = await launch();
  assert.equal(offline.status, 0);
  assert.match(offline.stdout, /automatic updates are disabled/i);
  assert.equal(await fs.readFile(started, 'utf8'), 'yes');
});

test('Windows manual setup waits only for the installed baseline or versioned service', {
  skip: process.platform !== 'win32', timeout: 40_000,
}, async (t) => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-running-service-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const root = path.join(profile, 'Sthang Studio', 'app');
  const manualInstall = await manualInstallFixture(profile);
  await fs.writeFile(path.join(profile, 'package', 'INSTALL-NEW-PC.bat'), '@exit /b 0\r\n');
  const broker = path.join(root, 'scripts/update-runtime.mjs');
  const pending = path.join(root, 'updates/pending-install.json');
  await fs.mkdir(path.dirname(broker), { recursive: true });
  await fs.mkdir(path.dirname(pending));
  await fs.writeFile(broker, 'original');
  await fs.writeFile(pending, 'previous request');
  for (const [source, blocks] of [
    [root, true],
    [path.join(root, 'versions/0.91.0'), true],
    [path.join(root + '-other', 'versions/0.91.0'), false],
  ]) {
    const entry = path.join(source, 'scripts/dev.mjs');
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, "process.on('message', () => {}); process.send('ready');");
    const service = fork(entry, [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const closed = once(service, 'exit');
    try {
      assert.deepEqual(await Promise.race([once(service, 'message'), closed]), ['ready', undefined]);
      const result = manualInstall();
      assert.equal(result.status, blocks ? 1 : 0, result.stdout);
      assert.equal(service.exitCode, null);
      if (blocks) {
        assert.match(result.stdout, /Ctrl\+C/);
        assert.equal(await fs.readFile(broker, 'utf8'), 'original');
        assert.equal(await fs.readFile(pending, 'utf8'), 'previous request');
        await assert.rejects(fs.access(path.join(profile, 'Sthang Studio/.manual-install-pending')), { code: 'ENOENT' });
      }
    } finally {
      service.kill();
      await closed;
    }
  }
});

test('a pre-lock Windows apply is fenced during a manual upgrade and authenticated during legacy recovery', {
  skip: process.platform !== 'win32', timeout: 40_000,
}, async (t) => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-legacy-owner-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const root = path.join(profile, 'Sthang Studio', 'app');
  const script = path.join(root, 'scripts', 'update-runtime.mjs');
  const updates = path.join(root, 'updates');
  const pending = path.join(updates, 'pending-install.json');
  const journal = path.join(updates, 'transaction.json');
  const active = path.join(updates, 'active.json');
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.mkdir(updates);
  await fs.writeFile(script, "process.on('message', () => {}); process.send('ready');");
  const manualInstall = await manualInstallFixture(profile);
  const shortProfile = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:STUDIO_TEST_PROFILE).ShortPath`,
  ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, STUDIO_TEST_PROFILE: profile } }).stdout?.trim() || profile;
  const legacyRoot = path.join(shortProfile, 'Sthang Studio', 'app');
  const legacy = fork(path.join(legacyRoot, 'scripts', 'update-runtime.mjs'), ['apply', path.join(legacyRoot, 'updates', 'pending-install.json')], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(legacy, 'exit');
  try {
    assert.deepEqual(await Promise.race([once(legacy, 'message'), closed]), ['ready', undefined]);
    // Detect the old apply even in preparation, before its journal exists.
    const install = manualInstall();
    assert.equal(install.status, 1);
    assert.match(install.stdout, /another Studio installation or update is running/i);
    const target = { version: '1.2.3', relativePath: 'versions/1.2.3', manifestDigest: 'd'.repeat(64) };
    const transaction = { status: 'activating', ownerPid: legacy.pid, startedAt: new Date().toISOString(), target, previous: null };
    await fs.writeFile(journal, JSON.stringify(transaction));
    await fs.writeFile(active, JSON.stringify({ ...target, activatedAt: transaction.startedAt }));
    assert.equal(await recoverInterruptedActivation(root), 'activation-in-progress');
    assert.deepEqual(JSON.parse(await fs.readFile(journal)), transaction);
    // Even the same command and PID cannot own a journal older than its birth.
    transaction.startedAt = '2000-01-01T00:00:00.000Z';
    await fs.writeFile(journal, JSON.stringify(transaction));
    await fs.writeFile(active, JSON.stringify({ ...target, activatedAt: transaction.startedAt }));
    assert.equal(await recoverInterruptedActivation(root), true);
    await assert.rejects(fs.access(active), { code: 'ENOENT' });
  } finally {
    legacy.kill();
    await closed;
  }
});
