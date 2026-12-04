import fs from 'node:fs/promises';
import path from 'node:path';
import { compareVersions } from '../../scripts/update-protocol.mjs';
import { parseJson, requireRelease, validateNotes, versionPattern } from './model.mjs';

const dependencyGroups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function updateInternalDependencies(pkg, workspaces, oldVersion, nextVersion) {
  for (const group of dependencyGroups) {
    for (const [name, specifier] of Object.entries(pkg[group] ?? {})) {
      if (workspaces.has(name) && specifier === oldVersion) pkg[group][name] = nextVersion;
    }
  }
}

export async function prepareRelease(root, version, runner) {
  requireRelease(typeof version === 'string' && version.length <= 60 && versionPattern.test(version),
    'Provide the next numeric version as X.Y.Z.');
  const branch = await runner.run('git', ['symbolic-ref', '--quiet', 'HEAD'],
    { cwd: root, label: 'Release preparation branch', allowExit: [1] });
  requireRelease(branch.code === 0 && branch.bytes.toString().trim().startsWith('refs/heads/'),
    'Release preparation requires checking out a branch.');
  const tracked = await runner.run('git', ['status', '--porcelain', '--untracked-files=no'],
    { cwd: root, label: 'Release preparation tracked-tree cleanliness' });
  requireRelease(!tracked.bytes.length, 'Release preparation requires a clean tracked tree. Commit or stash tracked changes first.');
  const notes = await fs.readFile(path.join(root, 'release-notes', `v${version}.txt`)).catch(() => null);
  requireRelease(notes, `Create release-notes/v${version}.txt before preparing this release.`);
  validateNotes(notes);
  const changelog = await fs.readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
  requireRelease(changelog.split(/\r?\n/).some((line) => line.trimEnd() === `## ${version}`),
    `Add a ## ${version} section to CHANGELOG.md before preparing this release.`);

  const files = new Map();
  async function document(relative) {
    const before = await fs.readFile(path.join(root, relative), 'utf8');
    const value = parseJson(before, relative);
    files.set(relative, { before, value });
    return value;
  }
  const pkg = await document('package.json');
  const oldVersion = pkg.version;
  requireRelease(typeof oldVersion === 'string' && versionPattern.test(oldVersion) && compareVersions(version, oldVersion) > 0,
    'The new release version must be strictly greater than the current version.');
  requireRelease(Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0, 'Root package.json must declare workspaces.');
  const lock = await document('package-lock.json');
  requireRelease(lock.version === oldVersion && lock.packages?.['']?.version === oldVersion,
    'Root package-lock versions must match package.json before preparation.');
  const workspaces = new Map();
  for await (const match of fs.glob(pkg.workspaces.map((workspace) => `${workspace}/package.json`),
    { cwd: root, exclude: ['**/node_modules'] })) {
    const relative = match.replaceAll('\\', '/');
    const directory = path.posix.dirname(relative);
    const workspace = await document(relative);
    requireRelease(typeof workspace.name === 'string' && !workspaces.has(workspace.name) && workspace.version === oldVersion
      && lock.packages[directory]?.version === oldVersion, `${relative} and its lockfile entry must match the old release version.`);
    workspaces.set(workspace.name, { workspace, locked: lock.packages[directory] });
  }
  const lockedWorkspaces = Object.entries(lock.packages)
    .filter(([name, value]) => name && !name.split('/').includes('node_modules') && typeof value?.version === 'string');
  requireRelease(workspaces.size > 0 && lockedWorkspaces.length === workspaces.size,
    'Declared workspaces and workspace lockfile entries differ.');
  for (const target of [pkg, lock, lock.packages[''], ...[...workspaces.values()].flatMap(({ workspace, locked }) => [workspace, locked])]) {
    target.version = version;
    updateInternalDependencies(target, workspaces, oldVersion, version);
  }

  // Source identity follows package.json. The published version, claims, and evidence retain their own approval.
  const manifest = await document('.sthang/product-manifest.json');
  requireRelease(manifest.proposal?.release?.sourceVersion === oldVersion, 'Product manifest source version differs from package.json.');
  manifest.proposal.release.sourceVersion = version;
  const evidence = path.join(root, '.sthang/macos-release-build.json');
  const originalEvidence = await fs.readFile(evidence);
  const written = [];
  try {
    for (const [name, { before, value }] of files) {
      const file = path.join(root, name);
      requireRelease(await fs.readFile(file, 'utf8') === before, `${name} changed during release preparation.`);
      written.push([file, before]);
      await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
    }
    const options = { cwd: root, timeout: 20 * 60_000 };
    await runner.run('npm', ['run', 'build'], { ...options, label: 'Prepared release build' });
    await runner.run('npm', ['run', 'update:macos-build-evidence'], { ...options, label: 'macOS release build evidence update' });
  } catch (error) {
    for (const [file, before] of written.reverse()) await fs.writeFile(file, before);
    await fs.writeFile(evidence, originalEvidence);
    throw error;
  }
}
