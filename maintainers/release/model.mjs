import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HEX_64, MAX_PACKAGE_BYTES, sanitizeReleaseNotes, sha256 } from '../../scripts/update-protocol.mjs';

export const repository = 'Sthang-Co-Ltd/Sthang-Studio';
export const commitPattern = /^[a-f0-9]{40}$/;
export const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const reviewedWrangler = '4.143.0';
export const outward = {
  draft: 'create a GitHub draft prerelease pinned to the build commit and upload the ten exact candidate assets',
  accept: 'dispatch Windows and Apple Silicon native acceptance with the build commit and archive hashes',
  stage: 'stage and read back both acceptance-qualified OTA ZIPs in private R2',
  sign: 'find or create the release issue and post /studio-ota-sign and /studio-ota-sign-macos after per-platform R2 readback',
  publish: 'remove the six OTA-only draft assets, write the release notes, and publish the GitHub prerelease with the four verified recovery assets',
  promote: 'post /studio-ota-promote and /studio-ota-promote-macos and verify both public latest pointers',
};

export class ReleaseError extends Error {}

export function requireRelease(condition, message) {
  if (!condition) throw new ReleaseError(message);
}

export function parseJson(bytes, label) {
  try {
    return JSON.parse(String(bytes).replace(/^\uFEFF/, ''));
  } catch {
    throw new ReleaseError(`${label} is malformed.`);
  }
}

export async function readJson(file, label, { optional = false } = {}) {
  try {
    return parseJson(await fs.readFile(file), label);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError(`${label} could not be read.`);
  }
}

export async function writeRecord(file, record) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export function platforms(version) {
  return [
    {
      name: 'windows-x64', route: 'windows', suffix: '', staging: 'staging',
      recovery: `Sthang-Studio-Windows-v${version}.zip`,
      ota: `Sthang-Studio-OTA-v${version}.zip`,
      manifest: `Sthang-Studio-OTA-v${version}.release.unsigned.json`,
      stageScript: 'scripts/stage-ota-candidate.ps1', trust: 'config/update-trust-root.json',
      workflow: 'windows-acceptance.yml',
    },
    {
      name: 'macos-arm64', route: 'macos-arm64', suffix: '-macos', staging: 'staging/macos-arm64',
      recovery: `Sthang-Studio-macOS-Apple-Silicon-v${version}.zip`,
      ota: `Sthang-Studio-OTA-macOS-Apple-Silicon-v${version}.zip`,
      manifest: `Sthang-Studio-OTA-macOS-Apple-Silicon-v${version}.release-unsigned.json`,
      stageScript: 'scripts/stage-macos-ota-candidate.ps1', trust: 'config/update-trust-root-macos.json',
      workflow: 'macos-acceptance.yml',
    },
  ];
}

export const recoveryNames = (platform) => [platform.recovery, `${platform.recovery}.sha256`];
export const draftNames = (platform) => [...recoveryNames(platform), platform.ota, `${platform.ota}.sha256`, platform.manifest];

export function validateNotes(raw) {
  const normalized = raw.toString('utf8').replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const lines = normalized.split('\n');
  requireRelease(lines.length <= 40 && lines.every((line) => line.length <= 240) && normalized.length <= 4000,
    'Release notes exceed 40 lines, 240 characters per line, or 4000 characters.');
  requireRelease(/^[\t\n\x20-\x7e]*$/.test(normalized), 'Release notes must use plain ASCII text as required by verify:manifest.');
  const notes = sanitizeReleaseNotes(normalized);
  requireRelease(notes && notes === normalized.split('\n').map((line) => line.trimEnd()).join('\n').trim(),
    'Release notes must contain bounded plain text.');
  return notes;
}

export function validIdentity(value) {
  return typeof value?.sha256 === 'string' && HEX_64.test(value.sha256)
    && Number.isSafeInteger(value.size) && value.size > 0 && value.size <= MAX_PACKAGE_BYTES;
}

export function identity(bytes) {
  return { sha256: sha256(bytes), size: bytes.length };
}

export function sameIdentity(left, right) {
  return validIdentity(left) && validIdentity(right) && left.sha256 === right.sha256 && left.size === right.size;
}

export function verifySidecar(bytes, name, expected) {
  const [digest, filename, ...extra] = bytes.toString('utf8').replace(/^\uFEFF/, '').trim().split(/\s+/);
  requireRelease(!extra.length && filename?.replace(/^\*/, '') === name && expected.sha256 === digest?.toLowerCase(),
    `${name} does not match its SHA-256 sidecar.`);
}

export async function fileBytes(file, label, max = MAX_PACKAGE_BYTES) {
  try {
    const stat = await fs.lstat(file);
    requireRelease(stat.isFile() && stat.size > 0 && stat.size <= max, `${label} must be a bounded regular file.`);
    const bytes = await fs.readFile(file);
    requireRelease(bytes.length === stat.size, `${label} changed while being read.`);
    return bytes;
  } catch (error) {
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError(`${label} is unavailable.`);
  }
}

export const recordPath = (state) => path.join(state.dir, 'build.json');
export const stagingReceipt = (state, platform) => path.join(state.dir, `stage-${platform.name}.json`);
