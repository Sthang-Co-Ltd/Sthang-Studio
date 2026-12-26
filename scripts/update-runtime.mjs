import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIVATION_HEADER, WEB_IDENTITY_FILE, WEB_IDENTITY_PATH, validateWebIdentity } from './web-runtime-identity.mjs';
import {
  HEX_64,
  compareVersions,
  exactVersion,
  sha256,
  validateReleaseManifest,
  validateTrustRoot,
} from './update-protocol.mjs';

export async function readJson(file, fallback = null) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}

async function readRequiredJson(file, label) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { throw new Error(`${label} is invalid or missing.`); }
}

const atomicWriteQueues = new Map();
const WINDOWS_RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameAtomicWithRetry(temp, file) {
  const maxAttempts = process.platform === 'win32' ? 12 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rename(temp, file);
      return;
    } catch (error) {
      const retryable = process.platform === 'win32'
        && WINDOWS_RENAME_RETRY_CODES.has(error?.code)
        && attempt < maxAttempts;
      if (!retryable) throw error;
      await wait(Math.min(250, 5 * (2 ** (attempt - 1))));
    }
  }
}

async function syncParentDirectory(file) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(path.dirname(path.resolve(file)), 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function removeFileDurable(file) {
  await fs.rm(file, { force: true });
  await syncParentDirectory(file);
}

async function writeJsonAtomicUnlocked(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameAtomicWithRetry(temp, file);
    await syncParentDirectory(file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export function writeJsonAtomic(file, value) {
  const resolvedFile = path.resolve(file);
  const key = process.platform === 'win32' ? resolvedFile.toLowerCase() : resolvedFile;
  const previous = atomicWriteQueues.get(key) || Promise.resolve();
  const operation = previous
    .catch(() => {})
    .then(() => writeJsonAtomicUnlocked(resolvedFile, value));
  let tail;
  tail = operation
    .then(() => undefined, () => undefined)
    .finally(() => {
      if (atomicWriteQueues.get(key) === tail) atomicWriteQueues.delete(key);
    });
  atomicWriteQueues.set(key, tail);
  return operation;
}

export async function sha256File(file) {
  const digest = crypto.createHash('sha256');
  for await (const chunk of fsSync.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export function samePath(left, right, platform = process.platform) {
  const normalize = (value) => path.resolve(value).replace(/[\\/]+$/, '');
  const a = normalize(left);
  const b = normalize(right);
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function updatePlatformForRuntime(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') return 'windows-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  return '';
}

function brokerSourceRoot(installRoot, updatePlatform = updatePlatformForRuntime()) {
  return updatePlatform === 'macos-arm64' ? path.join(installRoot, 'app') : installRoot;
}

function trustRootPath(installRoot, updatePlatform = updatePlatformForRuntime()) {
  if (process.env.STHANG_STUDIO_UPDATE_TRUST_ROOT_FILE) {
    return path.resolve(process.env.STHANG_STUDIO_UPDATE_TRUST_ROOT_FILE);
  }
  const name = updatePlatform === 'macos-arm64' ? 'update-trust-root-macos.json' : 'update-trust-root.json';
  return path.join(brokerSourceRoot(installRoot, updatePlatform), 'config', name);
}

function safeFailureMessage(message) {
  return String(message || 'Update failed')
    .replace(/[\r\n\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\ufeff]+/gi, ' ')
    .replace(/https?:\/\/\S+/gi, '[update service]')
    .replace(/[A-Za-z]:\\[^\r\n]*/g, '[local path]')
    .replace(/\\\\[^\r\n]*/g, '[local path]')
    .trim()
    .slice(0, 500);
}

async function appendFailure(updateRoot, message) {
  await writeJsonAtomic(path.join(updateRoot, 'last-failure.json'), {
    failedAt: new Date().toISOString(),
    message: safeFailureMessage(message),
  });
}

const ACTIVATION_IN_PROGRESS = 'activation-in-progress';
class ManualInstallPending extends Error {}
const UV_FS_O_EXLOCK_WINDOWS = 0x10000000;
// Keep a strong module-level root for active lock FileHandles so V8 GC can
// never close an OS lock while an activation/recovery awaits an unsettled promise.
const activeInstallLocks = new Set();

function retainInstallLock(handle) {
  activeInstallLocks.add(handle);
  let closed = false;
  return {
    get fd() { return handle.fd; },
    async close() {
      if (closed) return;
      closed = true;
      activeInstallLocks.delete(handle);
      await handle.close();
    },
  };
}

// The handle is the ownership proof. Never unlink a POSIX lock file: a second
// opener could otherwise lock a different inode while the first is still held.
export async function tryInstallLock(installRoot) {
  if (process.platform === 'win32') {
    // libuv's UV_FS_O_EXLOCK (not exported in fs.constants) uses share mode 0,
    // the same exclusive kernel lock as the Windows manual installer.
    const lockFile = path.join(path.dirname(installRoot), '.manual-install.lock');
    let handle;
    try {
      handle = await fs.open(lockFile, fsSync.constants.O_CREAT | fsSync.constants.O_RDWR | UV_FS_O_EXLOCK_WINDOWS, 0o600);
    } catch (error) {
      if (error.code === 'EBUSY') return null;
      throw error;
    }
    // A crash can leave the manual installer between moving the last OTA
    // pointer and committing setup. Only that installer may recover its files.
    // Check under the shared lock before reading or writing any OTA controls.
    try {
      await fs.lstat(path.join(path.dirname(installRoot), '.manual-install-pending'));
    } catch (error) {
      if (error.code === 'ENOENT') return retainInstallLock(handle);
      // An unreadable recovery marker must also block activation.
    }
    await handle.close();
    throw new ManualInstallPending('Setup did not finish. Run Install Sthang Studio.bat again from the extracted Windows package.');
  }
  const handle = await fs.open(path.join(installRoot, '.studio-install.lock'), 'a+', 0o600);
  try {
    // flock applies to the inherited open file description. Node retains it
    // after Perl exits, including while update preparation blocks its event loop.
    const lock = spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e',
      'flock(STDIN, LOCK_EX|LOCK_NB) or exit(($!{EWOULDBLOCK} || $!{EAGAIN}) ? 43 : 1)'],
    { stdio: [handle.fd, 'ignore', 'ignore'] });
    if (lock.status === 0) return retainInstallLock(handle);
    if (lock.status !== 43) throw new Error('Studio could not lock the installation.');
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return null;
}

export async function recoverInterruptedActivation(installRoot) {
  const lock = await tryInstallLock(installRoot);
  if (!lock) return ACTIVATION_IN_PROGRESS;
  try { return await recoverUnderLock(installRoot); }
  finally { await lock.close(); }
}

async function readControl(file) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function ownsActivePointer(transaction, active) {
  const target = transaction.target;
  if (!active || !target || active.version !== target.version || active.relativePath !== target.relativePath
    || active.manifestDigest !== target.manifestDigest) return false;
  if (transaction.transactionId) return active.schemaVersion === 1 && active.transactionId === transaction.transactionId
    && active.activatedAt === transaction.startedAt;
  if (active.transactionId) return false;
  // Released pre-transactionId brokers (e.g. v0.90.0) wrote transaction.startedAt
  // and active.activatedAt in two separate calls, so activatedAt can be later
  // than startedAt, never earlier.
  if (!active.activatedAt || !transaction.startedAt || active.activatedAt === transaction.startedAt) return true;
  const startedAt = Date.parse(transaction.startedAt);
  const activatedAt = Date.parse(active.activatedAt);
  return Number.isFinite(startedAt) && Number.isFinite(activatedAt) && activatedAt >= startedAt;
}

// A pre-lock broker can still be finishing a transaction during a manual
// upgrade. Only the installed broker command for this root, already running
// when the journal was written, can own a legacy journal.
async function legacyOwnerActive(installRoot, transaction) {
  if (transaction.transactionId) return false;
  const started = Date.parse(transaction.startedAt);
  if (!Number.isFinite(started)) return false;
  let pid = transaction.ownerPid;
  if (process.platform === 'darwin') {
    // Released Mac brokers also held shlock, including ones predating ownerPid.
    let lockedPid;
    try { lockedPid = Number((await fs.readFile(path.join(installRoot, '.manual-install.lock'), 'utf8')).trim()); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (pid != null && pid !== lockedPid) return false;
    pid = lockedPid;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  const pending = path.join(installRoot, 'updates', 'pending-install.json');
  if (process.platform === 'win32') {
    const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
      $ErrorActionPreference = 'Stop'
      function Resolve-LongPath([string]$Value) {
        if (-not $Value -or -not [IO.Path]::IsPathRooted($Value)) { return $null }
        try {
          $full = [IO.Path]::GetFullPath($Value)
          if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
          $tail = New-Object 'System.Collections.Generic.List[string]'
          $cursor = $full
          while ($cursor -and -not (Test-Path -LiteralPath $cursor)) {
            $parent = [IO.Path]::GetDirectoryName($cursor)
            if (-not $parent -or $parent -eq $cursor) { return $full }
            $tail.Add([IO.Path]::GetFileName($cursor))
            $cursor = $parent
          }
          if (-not $cursor) { return $full }
          $resolved = (Get-Item -LiteralPath $cursor -Force).FullName
          if ($resolved.Length -gt 3) { $resolved = $resolved.TrimEnd('\') }
          for ($i = $tail.Count - 1; $i -ge 0; $i--) { $resolved = Join-Path $resolved $tail[$i] }
          return $resolved
        } catch { return $null }
      }
      $p = Get-CimInstance Win32_Process -Filter "ProcessId = $env:STUDIO_PROBE_PID AND Name = 'node.exe'"
      if (!$p -or $p.CreationDate.ToUniversalTime() -gt [DateTimeOffset]::Parse($env:STUDIO_PROBE_TIME).UtcDateTime) { exit 0 }
      if ($p.CommandLine -notmatch '^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s+apply\s+(?:"([^"]+)"|(\S+))\s*$') { exit 0 }
      $argBroker = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
      $argPending = if ($Matches[3]) { $Matches[3] } else { $Matches[4] }
      $expectedBroker = Resolve-LongPath $env:STUDIO_PROBE_BROKER
      $expectedPending = Resolve-LongPath $env:STUDIO_PROBE_PENDING
      if ($expectedBroker -and $expectedPending -and (Resolve-LongPath $argBroker) -ieq $expectedBroker -and (Resolve-LongPath $argPending) -ieq $expectedPending) { exit 43 }
      exit 0
    `], { stdio: 'ignore', windowsHide: true, timeout: 10_000, env: {
      ...process.env, STUDIO_PROBE_PID: String(pid), STUDIO_PROBE_TIME: transaction.startedAt,
      STUDIO_PROBE_BROKER: path.join(installRoot, 'scripts', 'update-runtime.mjs'), STUDIO_PROBE_PENDING: pending,
    } });
    if (probe.status === 43) return true;
    if (probe.status !== 0) throw new Error('Studio could not verify the previous update process.');
  }
  if (process.platform === 'darwin') {
    const probe = spawnSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='],
      { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5_000 });
    if (probe.status === 1) return false;
    if (probe.status !== 0) throw new Error('Studio could not verify the previous update process.');
    const fields = /^\s*(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*?)\s*$/.exec(probe.stdout);
    if (!fields || !(Date.parse(fields[1] + ' GMT') <= started)) return false;
    const broker = path.join(installRoot, 'app', 'scripts', 'update-runtime.mjs');
    return [` ${broker} broker-macos ${installRoot}`, ` ${broker} apply ${pending}`].some((args) =>
      fields[2].endsWith(args) && path.basename(fields[2].slice(0, -args.length)) === 'node');
  }
  return false;
}

async function recoverUnderLock(installRoot) {
  const updateRoot = path.join(installRoot, 'updates');
  const transactionFile = path.join(updateRoot, 'transaction.json');
  const transaction = await readControl(transactionFile);
  if (!transaction || transaction.status !== 'activating') return false;
  if (await legacyOwnerActive(installRoot, transaction)) return ACTIVATION_IN_PROGRESS;
  const activeFile = path.join(updateRoot, 'active.json');
  const selected = ownsActivePointer(transaction, await readControl(activeFile));
  if (selected) {
    if (transaction.previous) await writeJsonAtomic(activeFile, transaction.previous);
    else await removeFileDurable(activeFile);
  }
  await removeFileDurable(transactionFile);
  await appendFailure(updateRoot, selected
    ? 'An interrupted Studio update was rolled back before launch. The previous version remains active.'
    : 'An interrupted Studio update was cleared before launch. The current version remains selected.');
  return true;
}

export async function resolveActiveSourceRoot(installRoot, updatePlatform = updatePlatformForRuntime()) {
  const baseline = brokerSourceRoot(installRoot, updatePlatform);
  const active = await readJson(path.join(installRoot, 'updates', 'active.json'));
  if (!active) return { sourceRoot: baseline, activeVersion: '' };
  const version = exactVersion(String(active.version || ''), 'active version');
  const manifestDigest = String(active.manifestDigest || '').toLowerCase();
  if (!HEX_64.test(manifestDigest)) throw new Error('The active Studio manifest identity is invalid.');
  const relativePath = String(active.relativePath || '').replaceAll('\\', '/');
  if (relativePath !== 'versions/' + version) throw new Error('The active Studio version path is invalid.');
  const versionsRoot = path.join(installRoot, 'versions');
  const sourceRoot = path.resolve(installRoot, ...relativePath.split('/'));
  if (!isInside(versionsRoot, sourceRoot)) throw new Error('The active Studio version is outside the immutable version area.');
  const marker = await readRequiredJson(path.join(sourceRoot, '.sthang-update-version.json'), 'The active Studio version marker');
  if (
    marker.schemaVersion !== 1
    || marker.version !== version
    || String(marker.manifestDigest || '').toLowerCase() !== manifestDigest
  ) throw new Error('The active Studio version marker is invalid.');
  const required = updatePlatform === 'macos-arm64'
    ? ['run-macos.sh', 'apps/server/dist/index.js', 'apps/web/dist/index.html', 'packages/shared/dist/index.js']
    : ['scripts/dev.mjs'];
  for (const relative of required) await fs.access(path.join(sourceRoot, ...relative.split('/')));
  return { sourceRoot, activeVersion: version };
}

function launchedProcessAlive(child) {
  return Boolean(child?.pid) && child.exitCode === null && child.signalCode === null && !child.killed;
}

export async function activateWithRollback(options) {
  const lock = await tryInstallLock(options.installRoot);
  if (!lock) throw new Error('Another Studio installation or update is running.');
  try {
    if (await recoverUnderLock(options.installRoot) === ACTIVATION_IN_PROGRESS) {
      throw new Error('Another Studio installation or update is running.');
    }
    return await activateUnderLock(options);
  } finally { await lock.close(); }
}

async function activateUnderLock({ installRoot, target, launch, healthCheck, stop }) {
  const updateRoot = path.join(installRoot, 'updates');
  const activeFile = path.join(updateRoot, 'active.json');
  const transactionFile = path.join(updateRoot, 'transaction.json');
  const previous = await readControl(activeFile);
  const transaction = { schemaVersion: 1, status: 'activating', transactionId: crypto.randomUUID(),
    ownerPid: process.pid, previous, target, startedAt: new Date().toISOString() };
  const candidatePointer = { schemaVersion: 1, ...target, activatedAt: transaction.startedAt, transactionId: transaction.transactionId };
  const candidateIsActive = async () => ownsActivePointer(transaction, await readControl(activeFile));
  await writeJsonAtomic(transactionFile, transaction);
  let launched;
  const health = new AbortController();
  const stopped = () => health.abort();
  const requireAlive = () => {
    if (health.signal.aborted || !launchedProcessAlive(launched)) {
      throw new Error('The new Studio process stopped before activation completed.');
    }
  };
  try {
    await writeJsonAtomic(activeFile, candidatePointer);
    launched = await launch();
    launched.once('exit', stopped);
    launched.once('error', stopped);
    requireAlive();
    const healthy = await healthCheck(launched, health.signal);
    requireAlive();
    if (!healthy) throw new Error('The new Studio version did not become healthy.');
    if (!await candidateIsActive()) throw new Error('The active Studio pointer changed before activation completed.');
    requireAlive();
    await writeJsonAtomic(path.join(updateRoot, 'rollback.json'), {
      schemaVersion: 1,
      previous,
      active: target,
      replacedAt: new Date().toISOString(),
    });
    requireAlive();
    await removeFileDurable(transactionFile);
    requireAlive();
    return { previous, launched };
  } catch (error) {
    health.abort();
    if (launched) await stop(launched).catch(() => {});
    if (await candidateIsActive()) {
      if (previous) await writeJsonAtomic(activeFile, previous);
      else await removeFileDurable(activeFile);
    }
    await removeFileDurable(transactionFile);
    throw error;
  } finally {
    health.abort();
    launched?.removeListener('exit', stopped);
    launched?.removeListener('error', stopped);
  }
}

// Total and per-attempt deadlines cover DNS/connect, headers and the complete
// body, including an endless trickle. All terminal events converge once, and all
// timers/sockets are disposed on success, timeout, process exit or cancellation.
export function urlReady(url, expected, timeoutMs = 90_000, {
  signal, attemptTimeoutMs = 1_500, retryMs = 400, maxBodyBytes = 32_000,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let retryTimer;
    let requestTimer;
    let request;
    let response;
    const deadlineAt = performance.now() + timeoutMs;
    const clearAttempt = () => {
      clearTimeout(requestTimer);
      response?.destroy();
      request?.destroy();
      response = undefined;
      request = undefined;
    };
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(retryTimer);
      signal?.removeEventListener('abort', abort);
      clearAttempt();
      resolve(ready);
    };
    const abort = () => finish(false);
    const deadline = setTimeout(abort, Math.max(0, timeoutMs));
    const attempt = () => {
      if (settled) return;
      const remaining = deadlineAt - performance.now();
      if (remaining <= 0) return finish(false);
      const attemptDeadlineAt = performance.now() + Math.min(attemptTimeoutMs, remaining);
      let completed = false;
      const complete = (ready) => {
        if (completed || settled) return;
        completed = true;
        clearAttempt();
        if (performance.now() >= deadlineAt) return finish(false);
        if (ready && performance.now() < attemptDeadlineAt) return finish(true);
        retryTimer = setTimeout(attempt, Math.min(retryMs, Math.max(0, deadlineAt - performance.now())));
      };
      requestTimer = setTimeout(() => complete(false), Math.min(attemptTimeoutMs, remaining));
      try {
        request = http.get(url, { agent: false }, (incoming) => {
          if (completed || settled) { incoming.destroy(); return; }
          response = incoming;
          incoming.on('error', () => complete(false));
          incoming.on('aborted', () => complete(false));
          incoming.on('close', () => complete(false));
          if (incoming.statusCode !== 200
            || incoming.headers[ACTIVATION_HEADER.toLowerCase()] !== expected.activationId
            || Number(incoming.headers['content-length']) > maxBodyBytes) {
            complete(false); return;
          }
          let bytes = 0;
          const chunks = [];
          incoming.on('data', (chunk) => {
            if (completed || settled) return;
            bytes += chunk.length;
            if (bytes > maxBodyBytes) { complete(false); return; }
            chunks.push(chunk);
          });
          incoming.on('end', () => {
            if (completed || settled) return;
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const matches = expected.webBuildId
                ? parsed.schemaVersion === 1 && parsed.service === 'sthang-studio-web'
                  && parsed.version === expected.version && parsed.buildId === expected.webBuildId
                : parsed.ok === true && parsed.engineVersion === expected.version;
              complete(incoming.complete && matches);
            } catch { complete(false); }
          });
        });
        request.on('error', () => complete(false));
      } catch { complete(false); }
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted || !expected?.version || !expected?.activationId || timeoutMs <= 0) abort();
    else attempt();
  });
}

export function buildStudioStartSpec(installRoot, activation = false, platform = process.platform, activationId = crypto.randomUUID()) {
  const environment = { ...process.env };
  if (activation) {
    environment.STHANG_STUDIO_UPDATE_ACTIVATION = '1';
    environment.STHANG_STUDIO_ACTIVATION_ID = activationId;
  } else {
    delete environment.STHANG_STUDIO_UPDATE_ACTIVATION;
    delete environment.STHANG_STUDIO_ACTIVATION_ID;
  }
  if (platform === 'darwin') {
    const appRoot = path.join(installRoot, 'app');
    environment.STHANG_STUDIO_STATE_ROOT = installRoot;
    return {
      command: '/bin/bash',
      args: [path.join(appRoot, 'run-macos.sh')],
      cwd: appRoot,
      env: environment,
    };
  }
  const command = process.env.ComSpec || 'cmd.exe';
  return {
    command,
    args: ['/d', '/c', '.\\run-windows.bat'],
    cwd: installRoot,
    env: environment,
  };
}

async function startStudio(installRoot, activation = false, platform = process.platform, activationId) {
  const spec = buildStudioStartSpec(installRoot, activation, platform, activationId);
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    detached: true,
    windowsHide: false,
    stdio: 'ignore',
    env: spec.env,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  return child;
}

async function stopTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); }
  catch {
    try { process.kill(pid, 'SIGTERM'); } catch { }
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await wait(100);
    } catch {
      return;
    }
  }
  try { process.kill(-pid, 'SIGKILL'); }
  catch {
    try { process.kill(pid, 'SIGKILL'); } catch { }
  }
}

async function acquireMacInstallLock(installRoot) {
  const lockFile = path.join(installRoot, '.manual-install.lock');
  const shlock = process.env.STHANG_STUDIO_SHLOCK || '/usr/bin/shlock';
  const result = spawnSync(shlock, ['-p', String(process.pid), '-f', lockFile], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error('Another Sthang Studio installation/update is running.');
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      const owner = (await fs.readFile(lockFile, 'utf8')).trim();
      if (owner === String(process.pid)) await fs.rm(lockFile, { force: true });
    } catch { }
  };
}

export async function validatePending(pendingPath, updatePlatform = updatePlatformForRuntime()) {
  if (!updatePlatform) throw new Error('Studio updates are not supported on this platform.');
  const resolvedPending = path.resolve(pendingPath);
  const updateRoot = path.dirname(resolvedPending);
  const installRoot = path.dirname(updateRoot);
  if (path.basename(resolvedPending).toLowerCase() !== 'pending-install.json' || path.basename(updateRoot).toLowerCase() !== 'updates') {
    throw new Error('The pending Studio update location is invalid.');
  }
  const pending = await readRequiredJson(resolvedPending, 'The pending Studio update');
  if (pending.schemaVersion !== 1) throw new Error('The pending Studio update schema is invalid.');
  const declaredInstallRoot = path.resolve(String(pending.installRoot || ''));
  const declaredUpdateRoot = path.resolve(String(pending.updateRoot || ''));
  const versionsRoot = path.resolve(String(pending.versionsRoot || ''));
  const pathPlatform = updatePlatform === 'windows-x64' ? 'win32' : 'darwin';
  if (
    !samePath(declaredInstallRoot, installRoot, pathPlatform)
    || !samePath(declaredUpdateRoot, updateRoot, pathPlatform)
    || !samePath(versionsRoot, path.join(installRoot, 'versions'), pathPlatform)
  ) {
    throw new Error('The pending Studio update roots are invalid.');
  }
  if (String(pending.platform || '') !== updatePlatform) throw new Error('The pending Studio update platform is invalid.');

  const currentVersion = exactVersion(String(pending.currentVersion || ''), 'current version');
  const targetVersion = exactVersion(String(pending.targetVersion || ''), 'target version');
  if (compareVersions(targetVersion, currentVersion) <= 0) throw new Error('The pending Studio release is not newer than the active version.');
  const manifestDigest = String(pending.manifestDigest || '').toLowerCase();
  if (!HEX_64.test(manifestDigest)) throw new Error('The pending Studio manifest digest is invalid.');

  const stageRoot = path.join(updateRoot, 'staging', targetVersion);
  const manifestPath = path.resolve(String(pending.manifestPath || ''));
  const packagePath = path.resolve(String(pending.packagePath || ''));
  if (
    !isInside(updateRoot, stageRoot)
    || !samePath(path.dirname(manifestPath), stageRoot, pathPlatform)
    || !samePath(path.dirname(packagePath), stageRoot, pathPlatform)
  ) {
    throw new Error('The staged Studio update paths are invalid.');
  }
  if (path.basename(manifestPath).toLowerCase() !== 'release.json' || path.basename(packagePath).toLowerCase() !== 'package.zip') {
    throw new Error('The staged Studio update files are invalid.');
  }

  const trustValue = await readRequiredJson(trustRootPath(installRoot, updatePlatform), 'The Studio update trust root');
  if (process.env.STHANG_STUDIO_BROKER_VERSION) trustValue.brokerVersion = process.env.STHANG_STUDIO_BROKER_VERSION;
  const trust = validateTrustRoot(trustValue);
  if (!trust.provisioned) throw new Error('The Studio production update trust root is not provisioned.');
  if (trust.platform !== updatePlatform) throw new Error('The Studio update trust root does not match this platform.');
  const manifestBytes = await fs.readFile(manifestPath);
  if (sha256(manifestBytes) !== manifestDigest) throw new Error('The staged Studio manifest failed its final byte check.');
  const manifest = validateReleaseManifest(JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, '')), trust);
  if (manifest.version !== targetVersion) throw new Error('The staged Studio manifest version is invalid.');

  const packageStat = await fs.stat(packagePath);
  if (packageStat.size !== manifest.package.sizeBytes || await sha256File(packagePath) !== manifest.package.sha256) {
    throw new Error('The staged Studio package failed its final byte check.');
  }

  const targetRelativePath = String(pending.targetRelativePath || '').replaceAll('\\', '/');
  if (targetRelativePath !== `versions/${targetVersion}`) throw new Error('The pending Studio target path is invalid.');
  const targetDirectory = path.resolve(installRoot, ...targetRelativePath.split('/'));
  if (!isInside(versionsRoot, targetDirectory)) throw new Error('The prepared Studio target is invalid.');

  const verifiedPending = {
    schemaVersion: 1,
    platform: updatePlatform,
    createdAt: typeof pending.createdAt === 'string' ? pending.createdAt : new Date().toISOString(),
    verifiedAt: new Date().toISOString(),
    installRoot,
    updateRoot,
    versionsRoot,
    currentVersion,
    targetVersion,
    targetRelativePath,
    manifestDigest,
    manifestPath,
    packagePath,
  };
  await writeJsonAtomic(resolvedPending, verifiedPending);
  return { pending: verifiedPending, targetDirectory };
}

export async function applyPending(pendingPath) {
  const updatePlatform = updatePlatformForRuntime();
  if (!updatePlatform) throw new Error('Studio update activation is not supported on this platform.');
  pendingPath = path.resolve(pendingPath);
  const updateRoot = path.dirname(pendingPath);
  const installRoot = path.dirname(updateRoot);
  if (path.basename(pendingPath).toLowerCase() !== 'pending-install.json' || path.basename(updateRoot).toLowerCase() !== 'updates') {
    throw new Error('The pending Studio update location is invalid.');
  }
  const lock = await tryInstallLock(installRoot);
  if (!lock) throw new Error('Another Studio installation or update is running.');
  let releaseMacInstallLock;
  let failure;
  try {
    if (updatePlatform === 'macos-arm64') {
      releaseMacInstallLock = await acquireMacInstallLock(installRoot);
    }
    // A manual install or a winning broker may already have consumed the offer.
    await fs.access(pendingPath);
    if (await recoverUnderLock(installRoot) === ACTIVATION_IN_PROGRESS) {
      throw new Error('Another Studio installation or update is running.');
    }
    try {
      await prepareAndActivate(pendingPath, installRoot, updatePlatform, lock);
    } catch (error) {
      failure = error;
      await appendFailure(updateRoot, error instanceof Error ? error.message : error).catch(() => {});
      await fs.rm(pendingPath, { force: true }).catch(() => {});
    }
    if (!failure) {
      // Cleanup errors after commit must never relaunch over the healthy child.
      await fs.rm(pendingPath, { force: true });
      await fs.rm(path.join(updateRoot, 'last-failure.json'), { force: true });
    }
  } finally {
    try { await releaseMacInstallLock?.(); }
    finally { await lock.close(); }
  }
  if (failure) {
    const fallbackLauncher = updatePlatform === 'macos-arm64'
      ? path.join(installRoot, 'app', 'run-macos.sh')
      : path.join(installRoot, 'run-windows.bat');
    if (fsSync.existsSync(fallbackLauncher)) {
      await startStudio(installRoot, false, updatePlatform === 'macos-arm64' ? 'darwin' : 'win32');
    }
    throw failure;
  }
}

async function prepareAndActivate(pendingPath, installRoot, updatePlatform, lock) {
  const verified = await validatePending(pendingPath, updatePlatform);
  const brokerRoot = brokerSourceRoot(installRoot, updatePlatform);
  // If the broker exits during preparation, the direct preparer keeps the
  // same locked file description until it finishes changing the version tree.
  const stdio = ['inherit', 'inherit', 'inherit', lock.fd];
  const result = updatePlatform === 'windows-x64'
    ? spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(brokerRoot, 'scripts', 'prepare-studio-update.ps1'),
      '-PendingPath', path.resolve(pendingPath),
    ], { cwd: brokerRoot, stdio, windowsHide: false })
    : spawnSync('/bin/bash', [
      path.join(brokerRoot, 'scripts', 'prepare-studio-update-macos.sh'),
      path.resolve(pendingPath),
    ], {
      cwd: brokerRoot,
      stdio,
      env: {
        ...process.env,
        STHANG_STUDIO_STATE_ROOT: installRoot,
        STHANG_STUDIO_INSTALL_LOCK_HELD: '1',
      },
    });
  if (result.status !== 0) throw new Error('Studio could not prepare the staged update or its dependencies.');

  await fs.access(path.join(verified.targetDirectory, 'scripts', 'dev.mjs'));
  await fs.access(path.join(verified.targetDirectory, '.sthang-update-version.json'));
  if (updatePlatform === 'macos-arm64') {
    await fs.access(path.join(verified.targetDirectory, 'apps', 'server', 'dist', 'index.js'));
    await fs.access(path.join(verified.targetDirectory, 'apps', 'web', 'dist', 'index.html'));
    await fs.access(path.join(verified.targetDirectory, 'packages', 'shared', 'dist', 'index.js'));
  }
  const target = {
    version: verified.pending.targetVersion,
    relativePath: verified.pending.targetRelativePath,
    manifestDigest: verified.pending.manifestDigest,
  };
  // The signed/prepared frontend supplies its own identity. Never synthesize
  // it from API health, the expected version, or a generic successful HTML page.
  const webIdentity = validateWebIdentity(await readRequiredJson(
    path.join(verified.targetDirectory, 'apps', 'web', 'dist', WEB_IDENTITY_FILE),
    'The prepared Studio web identity',
  ), target.version);
  const activationId = crypto.randomUUID();
  const expected = { version: target.version, activationId };
  await activateUnderLock({
    installRoot,
    target,
    launch: async () => startStudio(installRoot, true, updatePlatform === 'macos-arm64' ? 'darwin' : 'win32', activationId),
    healthCheck: async (_child, signal) => {
      const webPort = updatePlatform === 'macos-arm64' ? 8787 : 5188;
      const [api, web] = await Promise.all([
        urlReady('http://127.0.0.1:8787/api/health', expected, 90_000, { signal }),
        urlReady(`http://127.0.0.1:${webPort}${WEB_IDENTITY_PATH}`, { ...expected, webBuildId: webIdentity.buildId }, 90_000, { signal }),
      ]);
      return api && web;
    },
    stop: async (child) => stopTree(child.pid),
  });
}

export async function brokerMac(installRoot) {
  if (updatePlatformForRuntime() !== 'macos-arm64') {
    throw new Error('The macOS Studio broker requires native Apple Silicon.');
  }
  const updateRoot = path.join(installRoot, 'updates');
  const pendingFile = path.join(updateRoot, 'pending-install.json');
  const baselineRoot = path.join(installRoot, 'app');
  let selection;
  if (process.env.STHANG_STUDIO_UPDATE_ACTIVATION !== '1') {
    if (await recoverInterruptedActivation(installRoot) === ACTIVATION_IN_PROGRESS) {
      console.log('A Studio installation or update is in progress.');
      return 0;
    }
  }
  try {
    selection = await resolveActiveSourceRoot(installRoot, 'macos-arm64');
  } catch (error) {
    console.warn('The active update pointer was invalid. The manually installed version will be used.', safeFailureMessage(error instanceof Error ? error.message : error));
    selection = { sourceRoot: baselineRoot, activeVersion: '' };
  }
  const environment = {
    ...process.env,
    STHANG_STUDIO_INSTALL_ROOT: installRoot,
    STHANG_STUDIO_STATE_ROOT: installRoot,
    STHANG_STUDIO_BROKER_CHILD: '1',
    STHANG_STUDIO_ENV_FILE: path.join(baselineRoot, 'apps', 'server', '.env'),
    STHANG_STUDIO_UPDATE_TRUST_ROOT_FILE: path.join(baselineRoot, 'config', 'update-trust-root-macos.json'),
    STHANG_STUDIO_ACTIVE_VERSION: selection.activeVersion,
    STHANG_STUDIO_BROKER_VERSION: '1.0.0',
  };
  delete environment.STHANG_STUDIO_UPDATE_ACTIVATION;
  const child = spawn('/bin/bash', [path.join(selection.sourceRoot, 'run-macos.sh')], {
    cwd: selection.sourceRoot,
    env: environment,
    stdio: 'inherit',
  });
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });
  if (exitCode !== 42) return Number(exitCode);
  if (!fsSync.existsSync(pendingFile)) throw new Error('Studio requested an update restart, but no verified pending release was found.');
  await applyPending(pendingFile);
  return 42;
}

async function cli() {
  const [command, argument] = process.argv.slice(2);
  if (command === 'recover') {
    if (!argument) throw new Error('Install root is required.');
    if (await recoverInterruptedActivation(path.resolve(argument)) === ACTIVATION_IN_PROGRESS) {
      process.exitCode = 43; // The Windows launcher must leave service startup to the updater.
    }
    return;
  }
  if (command === 'apply') {
    if (!argument) throw new Error('Pending update path is required.');
    await applyPending(path.resolve(argument));
    return;
  }
  if (command === 'broker-macos') {
    if (!argument) throw new Error('Install root is required.');
    process.exitCode = await brokerMac(path.resolve(argument));
    return;
  }
  throw new Error('Unknown update runtime command.');
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) cli().catch((error) => {
  if (error instanceof ManualInstallPending && process.argv[2] === 'recover') {
    console.log(error.message);
    process.exitCode = 44;
    return;
  }
  console.error('Sthang Studio update could not finish:', safeFailureMessage(error instanceof Error ? error.message : error));
  process.exitCode = 1;
});
