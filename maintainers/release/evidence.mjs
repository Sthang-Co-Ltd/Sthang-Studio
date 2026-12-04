import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions, MAX_PACKAGE_BYTES, sha256, UPDATE_HOST, validateLatestPointer,
  validateReleaseManifest, validateTrustRoot, verifySignedJson,
} from '../../scripts/update-protocol.mjs';
import {
  commitPattern, draftNames, fileBytes, identity, parseJson, readJson, recordPath, recoveryNames,
  ReleaseError, repository, requireRelease, reviewedWrangler, sameIdentity, stagingReceipt, validIdentity,
  verifySidecar,
} from './model.mjs';
import { fetchBytes } from './runner.mjs';

const unsignedLimit = 128 * 1024;

export function verifyManifest(state, platform, bytes, trust, signed) {
  let manifest;
  try {
    manifest = validateReleaseManifest(parseJson(bytes, 'Release manifest'), trust, { verifySignature: signed });
  } catch {
    throw new ReleaseError(`${platform.name} ${signed ? 'signed' : 'unsigned'} manifest or signature is invalid.`);
  }
  const prefix = `https://${UPDATE_HOST}/studio/${platform.route}/${state.tag}`;
  requireRelease(manifest.version === state.version && manifest.package.url === `${prefix}/${platform.ota}`
    && (!manifest.source || manifest.source.commit === state.commit),
  `${platform.name} manifest version, package URL, or source commit differs from the release.`);
  return manifest;
}

function verifyUnsigned(state, platform, bytes, ota, trust) {
  const manifest = verifyManifest(state, platform, bytes, trust, false);
  requireRelease(ota.sha256 === manifest.package.sha256 && ota.size === manifest.package.sizeBytes,
    `${platform.name} unsigned manifest does not bind the exact OTA ZIP.`);
}

export async function committedTrust(state, platform) {
  const bytes = await state.git(['show', `${state.commit}:${platform.trust}`], 'Committed Studio trust root');
  try {
    const trust = validateTrustRoot(parseJson(bytes, 'Committed Studio trust root'));
    requireRelease(trust.provisioned && trust.platform === platform.name, 'Trust root identity is invalid.');
    return trust;
  } catch {
    throw new ReleaseError(`${platform.name} committed update trust root is invalid.`);
  }
}

export async function readLocalArtifacts(state, dir) {
  const artifacts = {};
  for (const platform of state.platforms) {
    for (const name of draftNames(platform)) {
      const max = name.endsWith('.zip') ? MAX_PACKAGE_BYTES : unsignedLimit;
      artifacts[name] = identity(await fileBytes(path.join(dir, name), name, max));
    }
    for (const name of [platform.recovery, platform.ota]) {
      verifySidecar(await fileBytes(path.join(dir, `${name}.sha256`), 'Build checksum sidecar', 1024), name, artifacts[name]);
    }
    verifyUnsigned(state, platform, await fileBytes(path.join(dir, platform.manifest), 'Build unsigned manifest', unsignedLimit),
      artifacts[platform.ota], await committedTrust(state, platform));
  }
  return artifacts;
}

export async function readBuild(state) {
  const record = await readJson(recordPath(state), 'Build record', { optional: true });
  if (!record) return null;
  requireRelease(record.schemaVersion === 1 && record.version === state.version && commitPattern.test(record.commit ?? '')
    && Number.isFinite(Date.parse(record.builtAt ?? '')) && record.artifacts && typeof record.artifacts === 'object',
  'Build record version or schema is invalid.');
  return record;
}

export async function verifyBuild(state, record) {
  requireRelease(record?.commit === state.commit, 'Build record commit differs from the selected release commit.');
  const local = await readLocalArtifacts(state, state.dir);
  requireRelease(Object.keys(record.artifacts).length === Object.keys(local).length, 'Build record has unexpected or missing artifacts.');
  for (const [name, expected] of Object.entries(local)) {
    requireRelease(sameIdentity(record.artifacts[name], expected), `Build record size or SHA-256 mismatch for ${name}.`);
  }
  return record.artifacts;
}

export function checkReleaseTarget(state, release) {
  requireRelease(release, 'The matching GitHub prerelease does not exist.');
  if (release.draft) {
    requireRelease(release.target_commitish === state.commit, 'GitHub draft targets a different commit.');
  } else {
    requireRelease(state.tagCommit === state.commit, 'Published GitHub prerelease tag does not resolve to the release commit.');
    requireRelease(Number.isFinite(Date.parse(release.published_at ?? '')), 'GitHub publication timestamp is unavailable.');
  }
}

export async function verifyAssets(state, release, expected, { removingOta = false } = {}) {
  checkReleaseTarget(state, release);
  const allowed = state.platforms.flatMap(release.draft ? draftNames : recoveryNames);
  const required = release.draft && removingOta ? state.platforms.flatMap(recoveryNames) : allowed;
  const assets = new Map();
  for (const asset of release.assets) {
    requireRelease(allowed.includes(asset?.name) && !assets.has(asset.name), 'GitHub release contains an extra or duplicate asset.');
    requireRelease(asset.state === 'uploaded' && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= MAX_PACKAGE_BYTES,
      `GitHub asset metadata is invalid for ${asset.name}.`);
    assets.set(asset.name, asset);
  }
  for (const name of required) requireRelease(assets.has(name), `GitHub release is missing ${name}.`);

  const content = new Map();
  const actual = {};
  for (const [name, asset] of assets) {
    const max = name.endsWith('.zip') ? MAX_PACKAGE_BYTES : unsignedLimit;
    const bytes = release.draft
      ? await state.github.draftAsset(asset)
      : await fetchBytes(state.runner, `https://github.com/${repository}/releases/download/${state.tag}/${name}`,
        `Published asset ${name}`, { redirects: true, max });
    const item = identity(bytes);
    requireRelease(item.size === asset.size && item.size <= max, `GitHub asset size mismatch for ${name}.`);
    requireRelease(!asset.digest || asset.digest === `sha256:${item.sha256}`, `GitHub asset SHA-256 mismatch for ${name}.`);
    requireRelease(!expected || sameIdentity(expected[name], item), `GitHub asset does not match the build record for ${name}.`);
    if (!name.endsWith('.zip')) content.set(name, bytes);
    actual[name] = item;
  }
  for (const platform of state.platforms) {
    for (const name of [platform.recovery, platform.ota]) {
      if (actual[name] && content.has(`${name}.sha256`)) {
        verifySidecar(content.get(`${name}.sha256`), name, actual[name]);
      }
    }
    if (content.has(platform.manifest) && actual[platform.ota]) {
      verifyUnsigned(state, platform, content.get(platform.manifest), actual[platform.ota], await committedTrust(state, platform));
    }
  }
  return actual;
}

export function acceptWindow(release, record) {
  const available = release.assets.map((asset) => Date.parse(asset.updated_at ?? asset.created_at ?? ''));
  requireRelease(available.length && available.every(Number.isFinite), 'GitHub asset timestamps are unavailable.');
  return {
    since: Math.max(record ? Date.parse(record.builtAt) : 0, ...available),
    publishedAt: release.draft ? Infinity : Date.parse(release.published_at),
  };
}

export function acceptanceInputs(state, platform, artifacts) {
  return {
    candidate_commit: state.commit,
    recovery_sha256: artifacts[platform.recovery].sha256,
    ota_sha256: artifacts[platform.ota].sha256,
    ...(platform.suffix ? { candidate_tag: state.tag } : {}),
  };
}

export function eligibleRun(state, platform, run, window) {
  const created = Date.parse(run?.created_at ?? '');
  const file = `.github/workflows/${platform.workflow}`;
  return Number.isSafeInteger(run?.id) && run.id > 0 && run.event === 'workflow_dispatch'
    && run.head_branch === 'main' && run.head_sha === state.commit
    && [file, `${file}@main`, `${file}@refs/heads/main`].includes(run.path)
    && created >= window.since;
}

export async function acceptanceResult(state, platform, run, expected, window, before) {
  const result = { id: run.id, attempt: run.run_attempt };
  const attempt = await state.github.runAttempt(run.id, run.run_attempt);
  requireRelease(attempt?.id === run.id && attempt.run_attempt === run.run_attempt && eligibleRun(state, platform, attempt, window),
    `${platform.name} acceptance attempt does not bind the run, workflow, and release commit.`);
  const provenance = await state.github.runInputs(attempt, platform);
  const latest = await state.github.run(run.id);
  if (latest?.id !== run.id || latest.run_attempt !== attempt.run_attempt) {
    return { ...result, state: 'failed', reason: 'latest attempt changed during verification' };
  }
  if (provenance.state === 'verified'
    && !Object.entries(expected).every(([key, value]) => provenance.inputs[key] === value)) {
    return { ...result, state: 'different' };
  }
  if (attempt.status !== 'completed') return { ...result, state: 'pending' };
  if (attempt.conclusion !== 'success') return { ...result, state: 'failed' };
  const completedAt = Date.parse(attempt.updated_at ?? '');
  if (!Number.isFinite(completedAt) || completedAt < Date.parse(attempt.created_at) || completedAt >= before) {
    return { ...result, state: 'failed', reason: 'attempt completion before verification is unproven' };
  }
  if (completedAt >= window.publishedAt) {
    return { ...result, state: 'failed', reason: 'attempt did not complete before publication' };
  }
  if (provenance.state !== 'verified') return { ...result, state: provenance.state, reason: provenance.reason };
  return { ...result, state: 'complete' };
}

export async function acceptanceEvidence(state, platform, artifacts, window) {
  const listed = await state.github.runs(platform, window.since);
  const eligible = listed.filter((run) => eligibleRun(state, platform, run, window))
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at) || right.id - left.id);
  const expected = acceptanceInputs(state, platform, artifacts);
  for (const { id } of eligible) {
    const run = await state.github.run(id);
    requireRelease(run?.id === id && eligibleRun(state, platform, run, window),
      `${platform.name} acceptance run does not bind the workflow and release commit.`);
    const result = await acceptanceResult(state, platform, run, expected, window, state.startedAt);
    // Only a proven input mismatch permits looking past a newer run.
    if (result.state !== 'different') return result;
  }
  return { state: 'missing' };
}

export async function signerStatus(state, platform, issue) {
  const route = platform.suffix ? `${platform.route}/latest` : 'latest';
  const bytes = await fetchBytes(state.runner, `https://signer.sthang.app/v1/studio/issues/${issue.number}/${route}`,
    `${platform.name} signer status`, { optional: true });
  if (!bytes) return null;
  const result = parseJson(bytes, 'Signer status');
  requireRelease(result?.schemaVersion === 1 && result.product === 'sthang-studio' && result.issueNumber === issue.number,
    `${platform.name} signer status identity differs from the release issue.`);
  return result;
}

export async function signedEvidence(state, platform, issue, expected) {
  const base = `https://${UPDATE_HOST}/studio/${platform.route}/${state.tag}`;
  const manifestBytes = await fetchBytes(state.runner, `${base}/release.json`, `${platform.name} signed manifest`, { optional: true });
  if (!manifestBytes) return null;
  const trust = await committedTrust(state, platform);
  const manifest = verifyManifest(state, platform, manifestBytes, trust, true);
  const pkg = { sha256: manifest.package.sha256, size: manifest.package.sizeBytes };
  if (expected) requireRelease(sameIdentity(expected, pkg),
    `${platform.name} signed manifest package hash or size differs from the accepted build. This version must not be promoted. Prepare a new version.`);
  requireRelease(issue, `${platform.name} signed manifest exists without the single release issue.`);
  const manifestSha256 = sha256(manifestBytes);
  const attestationBytes = await fetchBytes(state.runner, `${base}/release-attestation.json`, `${platform.name} release attestation`);
  const attestation = parseJson(attestationBytes, 'Release attestation');
  try {
    verifySignedJson(attestation, trust);
  } catch {
    throw new ReleaseError(`${platform.name} release attestation signature is invalid.`);
  }
  requireRelease(attestation.schemaVersion === 1 && attestation.product === trust.product
    && attestation.platform === trust.platform && attestation.channel === trust.channel
    && attestation.operation === 'release-attestation' && attestation.version === state.version
    && attestation.source?.repository === repository && attestation.source.commit === state.commit
    && attestation.source.issueNumber === issue.number && attestation.manifestSha256 === manifestSha256
    && attestation.packageSha256 === pkg.sha256 && attestation.packageSizeBytes === pkg.size,
  `${platform.name} signed attestation differs from the release commit, issue, or package.`);
  const bytes = await fetchBytes(state.runner, manifest.package.url, `${platform.name} immutable OTA ZIP`, { max: pkg.size });
  requireRelease(sameIdentity(pkg, identity(bytes)), `${platform.name} immutable OTA ZIP differs from the signed manifest.`);
  const status = await signerStatus(state, platform, issue);
  if (!status) return null;
  requireRelease(status.operation === 'release-signed' || status.operation === 'latest-promoted',
    `${platform.name} signer reports signing or promotion failure. Inspect the release issue before retrying.`);
  requireRelease(status.sourceCommit === state.commit && status.version === state.version
    && status.manifestSha256 === manifestSha256 && (status.operation !== 'release-signed'
      || (status.packageSha256 === pkg.sha256 && status.packageSizeBytes === pkg.size)),
  `${platform.name} signer status does not bind the exact release manifest and commit.`);
  return { pkg, status, manifestSha256, trust };
}

export async function pointerEvidence(state, platform, signed, { allowOlder = false } = {}) {
  const bytes = await fetchBytes(state.runner, signed.trust.endpoint, `${platform.name} latest pointer`, { optional: allowOlder });
  if (!bytes) return false;
  let pointer;
  try {
    pointer = validateLatestPointer(parseJson(bytes, 'Latest pointer'), signed.trust);
  } catch {
    throw new ReleaseError(`${platform.name} latest pointer signature or schema is invalid.`);
  }
  if (allowOlder && compareVersions(pointer.version, state.version) < 0) return false;
  requireRelease(pointer.version === state.version, `${platform.name} latest pointer is for a different version.`);
  requireRelease(pointer.manifestUrl === `https://${UPDATE_HOST}/studio/${platform.route}/${state.tag}/release.json`
    && pointer.manifestSha256 === signed.manifestSha256 && signed.status.operation === 'latest-promoted'
    && signed.status.latestSha256 === sha256(bytes),
  `${platform.name} latest pointer differs from the signed release or promotion status.`);
  return true;
}

export async function stageRecorded(state, platform, expected) {
  const receipt = await readJson(stagingReceipt(state, platform), `${platform.name} staging readback record`, { optional: true });
  if (!receipt) return false;
  requireRelease(receipt.commit === state.commit && receipt.version === state.version && sameIdentity(receipt.package, expected),
    `${platform.name} staging readback record differs from the accepted build.`);
  return true;
}

export async function stageReadback(state, platform, expected) {
  const declared = await readJson(path.join(state.root, 'package.json'), 'package.json');
  const lock = await readJson(path.join(state.root, 'package-lock.json'), 'package-lock.json');
  const installed = await readJson(path.join(state.root, 'node_modules/wrangler/package.json'), 'Installed Wrangler');
  requireRelease(declared.devDependencies?.wrangler === reviewedWrangler
    && lock.packages?.['node_modules/wrangler']?.version === reviewedWrangler && installed.version === reviewedWrangler,
  `R2 readback requires the reviewed Wrangler ${reviewedWrangler}. Run npm ci.`);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-stage-readback-'));
  try {
    const file = path.join(directory, 'package.zip');
    await state.runner.run('wrangler', ['r2', 'object', 'get',
      `sthang-studio-updates/${platform.staging}/${state.commit}/package.zip`, '--remote', '--file', file],
    { cwd: state.root, label: `${platform.name} private R2 staging readback`, timeout: 120_000 });
    const actual = identity(await fileBytes(file, `${platform.name} private R2 readback`, 8 * 1024 * 1024));
    requireRelease(sameIdentity(actual, expected), `${platform.name} private R2 staging readback size or SHA-256 differs from native acceptance.`);
  } finally {
    // This is the sole file the download may create in our fresh temp folder.
    await fs.rm(path.join(directory, 'package.zip'), { force: true });
    await fs.rmdir(directory);
  }
}
