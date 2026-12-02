import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import test from 'node:test';
import { validateLatestPointer } from '../scripts/update-protocol.mjs';
import {
  STUDIO_REPOSITORY,
  STUDIO_REPOSITORY_ID,
  STUDIO_SIGNING_ACTOR_ID,
  STUDIO_SIGNING_ACTOR_LOGIN,
  STUDIO_PUBLIC_KEY_HEX,
  acceptedMainFromAtom,
  assertExactSourceTree,
  assertMacPackageMatchesSource,
  assertPackageMatchesSource,
  buildMacManifest,
  compareStudioVersions,
  handleRequest,
  isInactiveLatestPointer,
  latestPointerDocument,
  macPromotionIssueCommand,
  macReleaseIssueCommand,
  parseZip,
  putLatestPointerConditional,
  publishLatestPointerVerified,
  promotionIssueCommand,
  releaseChecksum,
  releaseIssueCommand,
  restoreLatestPointerConditional,
  verifyGithubWebhook,
  verifyWindowsRecoveryPackage,
} from '../infra/ota-signer/src/index.mjs';

let crcTable;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? (0xEDB88320 ^ (value >>> 1)) : (value >>> 1);
      crcTable[index] = value >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function u16(value) {
  const b = Buffer.alloc(2); b.writeUInt16LE(value); return b;
}
function u32(value) {
  const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b;
}

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const localName = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const content = Buffer.from(entry.content);
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0x0800;
    const localFlags = entry.localFlags ?? flags;
    const localMethod = entry.localMethod ?? method;
    const compressed = method === 0 ? content : zlib.deflateRawSync(content);
    const crc = crc32(content);
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(localFlags), u16(localMethod), u16(0), u16(0),
      u32(crc), u32(compressed.length), u32(content.length), u16(localName.length), u16(0), localName, compressed,
    ]);
    const central = Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(flags), u16(method), u16(0), u16(0),
      u32(crc), u32(compressed.length), u32(content.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32(entry.externalAttributes ?? 0), u32(offset), name,
    ]);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(central.length), u32(offset), u16(0),
  ]);
  return Buffer.concat([...locals, central, eocd]);
}

function releasePayload(overrides = {}) {
  return {
    action: 'created',
    repository: { full_name: STUDIO_REPOSITORY, id: STUDIO_REPOSITORY_ID },
    issue: { state: 'open', title: 'release: v0.8.0', number: 30 },
    comment: {
      id: 123,
      body: '/studio-ota-sign',
      author_association: 'OWNER',
      user: { login: STUDIO_SIGNING_ACTOR_LOGIN, id: STUDIO_SIGNING_ACTOR_ID },
    },
    sender: { login: STUDIO_SIGNING_ACTOR_LOGIN, id: STUDIO_SIGNING_ACTOR_ID },
    ...overrides,
  };
}

function requiredSource() {
  return new Map([
    ['package.json', Buffer.from('{}')],
    ['package-lock.json', Buffer.from('{}')],
    ['config/update-trust-root.json', Buffer.from('{}')],
    ['scripts/update-protocol.mjs', Buffer.from('protocol')],
    ['scripts/update-runtime.mjs', Buffer.from('runtime')],
    ['scripts/launch-studio.ps1', Buffer.from('launch')],
    ['scripts/prepare-studio-update.ps1', Buffer.from('prepare')],
    ['run-windows.bat', Buffer.from('run')],
    ['apps/server/src/index.ts', Buffer.from('source')],
  ]);
}

function windowsRecoveryFixture(version) {
  const payload = requiredSource();
  payload.set('package.json', Buffer.from(JSON.stringify({ version })));
  payload.set('config/update-trust-root.json', fs.readFileSync(new URL('../config/update-trust-root.json', import.meta.url)));
  payload.set('local-timing/requirements.txt', Buffer.from('test requirements'));
  const guide = 'docs/OTA-UPDATES.md';
  const installer = 'Install Sthang Studio.bat';
  const readme = 'Read Me.txt';
  const outer = `Sthang Studio ${version}/`;
  const source = new Map([
    ...payload,
    [guide, Buffer.from('Accepted updater guide\n')],
    ['packaging/windows/' + installer, Buffer.from('@echo off\r\n')],
    ['packaging/windows/' + readme, Buffer.from('Studio {{VERSION}}\n')],
    [`release-notes/v${version}.txt`, Buffer.from('Test release notes.')],
  ]);
  const entries = [
    { name: outer + installer, content: source.get('packaging/windows/' + installer) },
    { name: outer + readme, content: Buffer.from(`\uFEFFStudio ${version}\r\n\r\n`) },
    ...[...payload, [guide, source.get(guide)]].map(([name, content]) => ({
      name: outer + 'Sthang Studio Files/' + name, content,
    })),
  ];
  return { payload, source, entries };
}

test('Windows recovery verifies the versioned wrapper, updater guide and exact accepted payload with either ZIP separator', async () => {
  const version = '0.90.0';
  const { entries, source } = windowsRecoveryFixture(version);
  for (const separator of ['/', '\\']) {
    const paths = entries.map((e) => ({ ...e, name: e.name.replaceAll('/', separator) }));
    await verifyWindowsRecoveryPackage(makeZip(paths), source, version);
    for (const index of [0, 1, 2, paths.length - 1]) {
      const changed = paths.map((e, i) => i === index ? { ...e, content: 'different' } : e);
      await assert.rejects(verifyWindowsRecoveryPackage(makeZip(changed), source, version));
      await assert.rejects(verifyWindowsRecoveryPackage(makeZip(paths.filter((_, i) => i !== index)), source, version));
    }
  }
  const duplicate = { ...entries[0], name: entries[0].name.replaceAll('/', '\\') };
  for (const addition of [duplicate, { name: 'other.txt', content: 'extra' },
    { name: 'Sthang Studio 0.90.0/extra/', content: '' }]) {
    await assert.rejects(verifyWindowsRecoveryPackage(makeZip([...entries, addition]), source, version));
  }
});

async function macPackageFixture() {
  const commit = '1'.repeat(40);
  const tree = '2'.repeat(40);
  const lock = Buffer.from('{"lockfileVersion":3}\n');
  const dist = new Map([
    ['apps/server/dist/index.js', Buffer.from('server')],
    ['apps/web/dist/index.html', Buffer.from('<div id="root"></div>')],
    ['packages/shared/dist/index.js', Buffer.from('shared')],
  ]);
  const files = [...dist.entries()].map(([path, bytes]) => ({
    path,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  })).sort((a, b) => a.path.localeCompare(b.path));
  const lockSha = crypto.createHash('sha256').update(lock).digest('hex');
  const buildEvidence = Buffer.from(`${JSON.stringify({ schemaVersion: 1, packageLockSha256: lockSha, files }, null, 2)}\n`);
  const buildEvidenceSha = crypto.createHash('sha256').update(buildEvidence).digest('hex');
  const source = new Map([
    ['package.json', Buffer.from('{"version":"0.85.6"}')],
    ['package-lock.json', lock],
    ['config/update-trust-root-macos.json', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      product: 'sthang-studio',
      platform: 'macos-arm64',
      channel: 'preview',
      endpoint: 'https://updates.sthang.app/studio/macos-arm64/latest.json',
      keyId: 'studio-updates-ed25519-root-v1',
      publicKeyHex: '0e9ff5aaa1d9b3ea80887bd372d73fe83d5d7aaf51bfcfa09c3c07b1280cce5d',
      provisioned: true,
      brokerVersion: '1.0.0',
    }))],
    ['scripts/update-protocol.mjs', Buffer.from('protocol')],
    ['scripts/update-runtime.mjs', Buffer.from('runtime')],
    ['scripts/launch-studio-macos.sh', Buffer.from('launch')],
    ['scripts/prepare-studio-update-macos.sh', Buffer.from('prepare')],
    ['scripts/prepare-studio-update-macos.py', Buffer.from('prepare-py')],
    ['INSTALL-MACOS.sh', Buffer.from('install')],
    ['run-macos.sh', Buffer.from('run')],
    ['.sthang/macos-release-build.json', buildEvidence],
    ['release-notes/v0.85.6.txt', Buffer.from('Mac OTA fixture.')],
    ['local-timing/requirements.txt', Buffer.from('fixture==1\n')],
  ]);
  const derivedManifest = Buffer.from(`${JSON.stringify({
    schemaVersion: 2,
    sourceCommit: commit,
    sourceTree: tree,
    packageLockSha256: lockSha,
    buildEvidenceSha256: buildEvidenceSha,
    files,
  }, null, 2)}\n`);
  const packageEntries = new Map(source);
  packageEntries.delete('release-notes/v0.85.6.txt');
  packageEntries.set('.sthang/macos-curated-runtime', Buffer.from('production-runtime-v1\n'));
  packageEntries.set('.sthang/macos-derived-runtime.json', derivedManifest);
  for (const entry of dist) packageEntries.set(...entry);
  return { source, packageEntries, commit, tree };
}

test('ZIP parser verifies stored and deflated entries and strips GitHub archive root', async () => {
  const zip = makeZip([
    { name: 'repo-abcd/package.json', content: '{"version":"0.8.0"}', method: 8 },
    { name: 'repo-abcd/config/update-trust-root.json', content: '{}', method: 0 },
  ]);
  const parsed = await parseZip(zip, { stripFirstSegment: true });
  assert.equal(Buffer.from(parsed.entries.get('package.json')).toString(), '{"version":"0.8.0"}');
  assert.equal(Buffer.from(parsed.entries.get('config/update-trust-root.json')).toString(), '{}');
});

test('ZIP parser rejects unsafe Windows paths, protected state, symlinks, and local-header mismatches', async () => {
  const cases = [
    [{ name: '../evil.txt', content: 'x' }],
    [{ name: 'data/projects.json', content: 'x' }],
    [{ name: 'apps/server/.env', content: 'x' }],
    [{ name: 'apps\\server\\evil.txt', content: 'x' }],
    [{ name: 'apps/server/file.txt:stream', content: 'x' }],
    [{ name: 'apps/server/CON.txt', content: 'x' }],
    [{ name: 'apps/server/file. ', content: 'x' }],
    [{ name: 'apps/server/link', content: 'target', externalAttributes: 0xA0000000 }],
    [{ name: 'apps/server/file.txt', localName: 'apps/server/other.txt', content: 'x' }],
  ];
  for (const entries of cases) await assert.rejects(() => parseZip(makeZip(entries)));
});

test('source-archive mode may inspect protected scaffolding without allowing it into the OTA payload', async () => {
  const zip = makeZip([
    { name: 'repo-abcd/package.json', content: '{}' },
    { name: 'repo-abcd/data/.gitkeep', content: '' },
    { name: 'repo-abcd/apps/server/src/index.ts', content: 'source' },
  ]);
  await assert.rejects(() => parseZip(zip, { stripFirstSegment: true }), /protected runtime state/i);
  const parsed = await parseZip(zip, { stripFirstSegment: true, allowProtectedRuntimeState: true });
  assert.equal(parsed.entries.has('data/.gitkeep'), true);
  assert.equal(parsed.entries.has('apps/server/src/index.ts'), true);

  const source = requiredSource();
  source.set('data/.gitkeep', Buffer.from(''));
  const exactPayload = new Map([...source].filter(([path]) => path !== 'data/.gitkeep'));
  assert.doesNotThrow(() => assertPackageMatchesSource(exactPayload, source));
  const protectedPackage = new Map(source);
  assert.throws(() => assertPackageMatchesSource(protectedPackage, source), /file set/i);
});

test('package/source byte comparison requires critical files and rejects changed or extra files', () => {
  const source = requiredSource();
  const exact = new Map(source);
  assert.doesNotThrow(() => assertPackageMatchesSource(exact, source));

  const changed = new Map(exact);
  changed.set('apps/server/src/index.ts', Buffer.from('changed'));
  assert.throws(() => assertPackageMatchesSource(changed, source));

  const extra = new Map(exact);
  extra.set('README-extra.txt', Buffer.from('no'));
  assert.throws(() => assertPackageMatchesSource(extra, source));

  const missing = new Map(exact);
  missing.delete('scripts/update-runtime.mjs');
  assert.throws(() => assertPackageMatchesSource(missing, source));
});

test('macOS package provenance binds tracked source and derived output to committed build evidence', async () => {
  const fixture = await macPackageFixture();
  await assert.doesNotReject(() => assertMacPackageMatchesSource(fixture.packageEntries, fixture.source, {
    commit: fixture.commit,
    tree: fixture.tree,
  }));
  const tampered = new Map(fixture.packageEntries);
  tampered.set('apps/server/dist/index.js', Buffer.from('tampered'));
  await assert.rejects(
    () => assertMacPackageMatchesSource(tampered, fixture.source, { commit: fixture.commit, tree: fixture.tree }),
    /derived file|source-owned/i,
  );
  const manifest = await buildMacManifest(
    fixture.source,
    fixture.packageEntries,
    Buffer.from('zip-bytes'),
    1234,
    { commit: fixture.commit, tree: fixture.tree, publishedAt: '2026-09-29T00:00:00.000Z' },
  );
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.platform, 'macos-arm64');
  assert.equal(manifest.source.commit, fixture.commit);
  assert.equal(manifest.source.tree, fixture.tree);
  assert.match(manifest.package.url, /\/studio\/macos-arm64\//);
});

test('GitHub commit feed parsing accepts only the first exact commit entry', () => {
  const first = 'a'.repeat(40);
  const second = 'b'.repeat(40);
  const atom = `<?xml version="1.0"?><feed><entry><id>tag:github.com,2008:Grit::Commit/${first}</id></entry><entry><id>tag:github.com,2008:Grit::Commit/${second}</id></entry></feed>`;
  assert.equal(acceptedMainFromAtom(atom), first);
  assert.throws(() => acceptedMainFromAtom('<feed><entry><id>not-a-commit</id></entry></feed>'));
});

test('recovery tag source tree must exactly equal accepted source', () => {
  const accepted = new Map([
    ['package.json', Buffer.from('package')],
    ['README.md', Buffer.from('readme')],
  ]);
  assert.doesNotThrow(() => assertExactSourceTree(new Map(accepted), accepted, 'fixture tag'));
  const changed = new Map(accepted);
  changed.set('README.md', Buffer.from('changed'));
  assert.throws(() => assertExactSourceTree(changed, accepted, 'fixture tag'), /does not match/i);
  const missing = new Map(accepted);
  missing.delete('README.md');
  assert.throws(() => assertExactSourceTree(missing, accepted, 'fixture tag'), /does not match/i);
});

test('GitHub recovery checksum parser binds the exact archive filename', () => {
  const digest = 'c'.repeat(64);
  assert.equal(releaseChecksum(`${digest}  Sthang-Studio-Windows-v0.85.2.zip\r\n`, 'Sthang-Studio-Windows-v0.85.2.zip'), digest);
  assert.throws(() => releaseChecksum(`${digest}  other.zip\n`, 'Sthang-Studio-Windows-v0.85.2.zip'));
  assert.throws(() => releaseChecksum('not-a-checksum', 'Sthang-Studio-Windows-v0.85.2.zip'));
});

test('release command is exact, owner-bound, and never accepts pull-request comments', () => {
  assert.deepEqual(releaseIssueCommand(releasePayload()), {
    issueNumber: 30,
    commentId: 123,
    actor: STUDIO_SIGNING_ACTOR_LOGIN,
    actorId: STUDIO_SIGNING_ACTOR_ID,
  });
  assert.throws(() => releaseIssueCommand(releasePayload({ sender: { login: 'attacker', id: 9 } })));
  const wrong = releasePayload();
  wrong.comment.body = '/studio-ota-sign please';
  assert.throws(() => releaseIssueCommand(wrong));
  const pr = releasePayload();
  pr.issue.pull_request = { url: 'https://example.invalid/pr' };
  assert.throws(() => releaseIssueCommand(pr));
});

test('latest promotion command is separately exact and owner-bound', () => {
  const payload = releasePayload();
  payload.comment.body = '/studio-ota-promote';
  assert.deepEqual(promotionIssueCommand(payload), {
    issueNumber: 30,
    commentId: 123,
    actor: STUDIO_SIGNING_ACTOR_LOGIN,
    actorId: STUDIO_SIGNING_ACTOR_ID,
  });
  assert.throws(() => releaseIssueCommand(payload));
  const extra = releasePayload();
  extra.comment.body = '/studio-ota-promote now';
  assert.throws(() => promotionIssueCommand(extra));
  const outsider = releasePayload();
  outsider.comment.body = '/studio-ota-promote';
  outsider.sender = { login: 'attacker', id: 9 };
  assert.throws(() => promotionIssueCommand(outsider));
});

test('macOS signing and promotion commands are separate exact owner-bound authorities', () => {
  const signing = releasePayload();
  signing.comment.body = '/studio-ota-sign-macos';
  assert.deepEqual(macReleaseIssueCommand(signing), {
    issueNumber: 30,
    commentId: 123,
    actor: STUDIO_SIGNING_ACTOR_LOGIN,
    actorId: STUDIO_SIGNING_ACTOR_ID,
  });
  assert.throws(() => releaseIssueCommand(signing));
  const promotion = releasePayload();
  promotion.comment.body = '/studio-ota-promote-macos';
  assert.deepEqual(macPromotionIssueCommand(promotion), {
    issueNumber: 30,
    commentId: 123,
    actor: STUDIO_SIGNING_ACTOR_LOGIN,
    actorId: STUDIO_SIGNING_ACTOR_ID,
  });
  assert.throws(() => promotionIssueCommand(promotion));
});

test('promotion pointer construction is version-ordered and immutable-manifest bound', () => {
  assert.equal(compareStudioVersions('0.85.2', '0.85.0'), 1);
  assert.equal(compareStudioVersions('0.85.2', '0.85.2'), 0);
  assert.equal(compareStudioVersions('0.85.2-beta.1', '0.85.2'), -1);
  const manifestSha256 = 'a'.repeat(64);
  assert.deepEqual(latestPointerDocument('0.85.2', manifestSha256), {
    schemaVersion: 1,
    product: 'sthang-studio',
    platform: 'windows-x64',
    channel: 'preview',
    version: '0.85.2',
    manifestUrl: 'https://updates.sthang.app/studio/windows/v0.85.2/release.json',
    manifestSha256,
  });
  assert.throws(() => latestPointerDocument('0.85.2', 'bad'));
  assert.deepEqual(latestPointerDocument('0.85.6', manifestSha256, 'macos-arm64'), {
    schemaVersion: 1,
    product: 'sthang-studio',
    platform: 'macos-arm64',
    channel: 'preview',
    version: '0.85.6',
    manifestUrl: 'https://updates.sthang.app/studio/macos-arm64/v0.85.6/release.json',
    manifestSha256,
  });
});

test('latest pointer promotion uses conditional writes and never rolls an older pointer over a concurrent newer write', async () => {
  let sequence = 0;
  const state = { value: null };
  const bucket = {
    async put(_key, bytes, options = {}) {
      const condition = options.onlyIf || {};
      if (condition.etagDoesNotMatch === '*' && state.value) return null;
      if (condition.etagMatches !== undefined && state.value?.etag !== condition.etagMatches) return null;
      const stored = {
        etag: 'etag-' + (++sequence),
        bytes: Buffer.from(bytes),
        httpMetadata: options.httpMetadata,
        customMetadata: options.customMetadata,
      };
      state.value = stored;
      return stored;
    },
  };

  const first = await putLatestPointerConditional(bucket, 'latest.json', Buffer.from('v1'), {
    httpMetadata: { contentType: 'application/json' },
  });
  assert.equal(state.value?.bytes.toString(), 'v1');
  assert.equal(first.etag, state.value?.etag);

  const previous = { ...state.value };
  const second = await putLatestPointerConditional(bucket, 'latest.json', Buffer.from('v2'), { previous });
  assert.equal(state.value?.bytes.toString(), 'v2');

  state.value = { ...state.value, etag: 'etag-' + (++sequence), bytes: Buffer.from('v3') };
  const restored = await restoreLatestPointerConditional(bucket, 'latest.json', previous, previous.bytes, second);
  assert.equal(restored, false);
  assert.equal(state.value?.bytes.toString(), 'v3');

  await assert.rejects(
    () => putLatestPointerConditional(bucket, 'latest.json', Buffer.from('stale'), { previous }),
    /latest pointer changed during promotion/i,
  );
});

function simulatedR2LatestBucket() {
  let sequence = 0;
  const state = { current: null, writes: [] };
  const bucket = {
    async put(_key, bytes, options = {}) {
      const condition = options.onlyIf || {};
      state.writes.push({ condition });
      if (condition.etagDoesNotMatch === '*' && state.current) return null;
      if (condition.etagMatches !== undefined && state.current?.etag !== condition.etagMatches) return null;
      const stored = {
        etag: `etag-${++sequence}`,
        bytes: Buffer.from(bytes),
        httpMetadata: options.httpMetadata,
        customMetadata: options.customMetadata,
      };
      state.current = stored;
      return stored;
    },
    // R2's real delete() has no conditional option. Using it here would race.
    async delete() { throw new Error('Unconditional delete must never be called.'); },
  };
  return { bucket, state };
}

test('failed first macOS public-pointer verification withdraws the offer via conditional inactive marker and allows safe retry', async () => {
  const { bucket, state } = simulatedR2LatestBucket();
  const latestKey = 'studio/macos-arm64/latest.json';
  const offered = Buffer.from('{"signed":"test-fixture-offer"}\n');
  const trust = JSON.parse(fs.readFileSync(new URL('../config/update-trust-root-macos.json', import.meta.url), 'utf8'));
  await assert.rejects(
    () => publishLatestPointerVerified(bucket, latestKey, offered, {
      platform: 'macos-arm64',
      verifyPublished: async () => { throw new Error('Synthetic public latest-pointer mismatch'); },
    }),
    /Synthetic public latest-pointer mismatch/,
  );
  const withdrawn = { ...state.current };
  assert.deepEqual(state.writes[0].condition, { etagDoesNotMatch: '*' });
  assert.deepEqual(state.writes[1].condition, { etagMatches: 'etag-1' });
  assert.equal(withdrawn.httpMetadata.cacheControl, 'no-store');
  assert.equal(isInactiveLatestPointer(withdrawn, withdrawn.bytes, 'macos-arm64'), true);
  assert.equal(isInactiveLatestPointer(withdrawn, withdrawn.bytes, 'windows-x64'), false);
  assert.equal(isInactiveLatestPointer({ ...withdrawn, customMetadata: {} }, withdrawn.bytes, 'macos-arm64'), false);
  assert.equal(isInactiveLatestPointer(withdrawn, Buffer.from('{}\n'), 'macos-arm64'), false);
  assert.notDeepEqual(withdrawn.bytes, offered);
  // The released client rejects this unsigned, versionless document as an offer.
  assert.throws(() => validateLatestPointer(JSON.parse(withdrawn.bytes.toString()), trust));

  const retried = Buffer.from('{"signed":"verified-retry"}\n');
  await publishLatestPointerVerified(bucket, latestKey, retried, {
    previous: withdrawn,
    previousBytes: withdrawn.bytes,
    platform: 'macos-arm64',
    verifyPublished: async () => {},
  });
  assert.deepEqual(state.writes[2].condition, { etagMatches: withdrawn.etag });
  assert.equal(state.current.bytes.toString(), retried.toString());
});

test('first macOS rollback never overwrites a concurrent newer pointer after public verification fails', async () => {
  const { bucket, state } = simulatedR2LatestBucket();
  const latestKey = 'studio/macos-arm64/latest.json';
  const newer = Buffer.from('{"signed":"newer-pointer"}\n');
  await assert.rejects(
    () => publishLatestPointerVerified(bucket, latestKey, Buffer.from('{"signed":"first-pointer"}\n'), {
      platform: 'macos-arm64',
      verifyPublished: async () => {
        // Another writer wins while the first is checking the public origin.
        const current = state.current;
        await putLatestPointerConditional(bucket, latestKey, newer, { previous: current });
        throw new Error('Synthetic public origin unavailable');
      },
    }),
    /safe recovery could not be confirmed/i,
  );
  assert.deepEqual(state.writes[2].condition, { etagMatches: 'etag-1' });
  assert.equal(state.current.bytes.toString(), newer.toString());
  assert.equal(isInactiveLatestPointer(state.current, state.current.bytes, 'macos-arm64'), false);
});

test('failed public verification of an existing signed pointer conditionally restores its original bytes and metadata', async () => {
  const { bucket, state } = simulatedR2LatestBucket();
  const key = 'studio/windows/latest.json';
  const oldBytes = Buffer.from('{"signed":"previous"}\n');
  const previous = await putLatestPointerConditional(bucket, key, oldBytes, {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    customMetadata: { sourceCommit: 'old' },
  });
  await assert.rejects(
    () => publishLatestPointerVerified(bucket, key, Buffer.from('{"signed":"candidate"}\n'), {
      previous,
      previousBytes: oldBytes,
      platform: 'windows-x64',
      verifyPublished: async () => { throw new Error('Synthetic immutable origin mismatch'); },
    }),
    /Synthetic immutable origin mismatch/,
  );
  assert.deepEqual(state.writes[2].condition, { etagMatches: 'etag-2' });
  assert.equal(state.current.bytes.toString(), oldBytes.toString());
  assert.deepEqual(state.current.customMetadata, { sourceCommit: 'old' });
});

test('GitHub webhook HMAC must match exact request body', async () => {
  const secret = 'a-very-long-production-webhook-secret';
  const body = Buffer.from('{"action":"created"}');
  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const request = new Request('https://signer.sthang.app/github/webhook', {
    method: 'POST',
    headers: { 'x-hub-signature-256': `sha256=${signature}` },
    body,
  });
  await assert.doesNotReject(() => verifyGithubWebhook(request, body, secret));
  const bad = new Request('https://signer.sthang.app/github/webhook', {
    method: 'POST',
    headers: { 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` },
    body,
  });
  await assert.rejects(() => verifyGithubWebhook(bad, body, secret));
});

test('a fresh promotion comment recovers a signed Windows release only after full provenance and signature checks', async (t) => {
  const version = '0.90.0';
  const commit = 'a'.repeat(40);
  const { source, payload, entries } = windowsRecoveryFixture(version);
  const zip = (map, root = '') => makeZip([...map].map(([name, content]) => ({ name: root + name, content })));
  const sourceZip = zip(source, 'repo/');
  const packageZip = zip(payload);
  const objects = new Map();
  const bucket = {
    get: (key) => objects.get(key),
    list: ({ prefix }) => ({ objects: [...objects.values()].filter((o) => o.key.startsWith(prefix)) }),
    put(key, data, options = {}) {
      const previous = objects.get(key);
      if (options.onlyIf?.etagDoesNotMatch === '*' && previous) return null;
      if (options.onlyIf?.etagMatches && previous?.etag !== options.onlyIf.etagMatches) return null;
      const bytes = Buffer.from(data);
      const object = { key, uploaded: new Date(), bytes, size: bytes.length, etag: crypto.hash('md5', bytes),
        customMetadata: options.customMetadata, arrayBuffer: () => bytes, json: () => JSON.parse(bytes) };
      objects.set(key, object);
      return object;
    },
  };
  bucket.put(`staging/${commit}/package.zip`, packageZip);
  const trusted = crypto.generateKeyPairSync('ed25519');
  const testPublicBytes = trusted.publicKey.export({ format: 'jwk' }).x;
  // Substitute an ephemeral trust root at the test boundary. All signing,
  // digest, signature verification, and conditional writes still execute.
  const subtle = crypto.webcrypto.subtle;
  const importKey = subtle.importKey.bind(subtle);
  t.mock.method(subtle, 'importKey', (format, bytes, ...rest) => {
    if (format === 'raw' && Buffer.from(bytes).toString('hex') === STUDIO_PUBLIC_KEY_HEX) {
      bytes = Buffer.from(testPublicBytes, 'base64url');
    }
    return importKey(format, bytes, ...rest);
  });
  const env = {
    STUDIO_UPDATES: bucket,
    STUDIO_GITHUB_WEBHOOK_SECRET: crypto.randomUUID(),
    STUDIO_SIGNING_KEY: { get: () => trusted.privateKey.export({ format: 'pem', type: 'pkcs8' }) },
  };
  const recovery = makeZip(entries);
  let windowsBytes = recovery;
  let temporarilyUnavailable = true;
  let mainRequests = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    if (url.hostname === 'github.com' && url.pathname.endsWith('/main.atom')) {
      mainRequests++;
      const res = new Response(`<entry><id>tag:github.com,2008:Grit::Commit/${commit}</id></entry>`);
      Object.defineProperty(res, 'url', { value: url.href });
      return res;
    }
    if (url.hostname === 'codeload.github.com') return new Response(sourceZip);
    const name = url.pathname.split('/').at(-1);
    if (url.hostname === 'github.com' && url.pathname.includes('/releases/download/')) {
      return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/' + name } });
    }
    if (url.hostname === 'release-assets.githubusercontent.com') {
      if (temporarilyUnavailable) return new Response(null, { status: 503 });
      const bytes = name.includes('Windows') ? windowsBytes : Buffer.from('companion recovery asset');
      return new Response(name.endsWith('.sha256') ? crypto.hash('sha256', bytes) + '  ' + name.slice(0, -7) : bytes);
    }
    if (url.hostname === 'updates.sthang.app') return new Response(objects.get(url.pathname.slice(1))?.bytes);
    assert.fail('Unexpected signer network request');
  });
  async function command(body, commentId, deliveryId = crypto.randomUUID()) {
    const payload = releasePayload();
    Object.assign(payload.comment, { id: commentId, body });
    const bytes = JSON.stringify(payload);
    const signature = crypto.createHmac('sha256', env.STUDIO_GITHUB_WEBHOOK_SECRET).update(bytes).digest('hex');
    return handleRequest(new Request('https://test.invalid/github/webhook', {
      method: 'POST', body: bytes, headers: {
        'x-github-event': 'issue_comment', 'x-github-delivery': deliveryId, 'x-hub-signature-256': 'sha256=' + signature,
      },
    }), env);
  }

  const signDelivery = crypto.randomUUID();
  assert.equal((await command('/studio-ota-sign', 1, signDelivery)).status, 202);
  const signedReads = mainRequests;
  assert.ok((await (await command('/studio-ota-sign', 1)).json()).duplicate);
  assert.ok((await (await command('/studio-ota-sign', 2, signDelivery)).json()).duplicate);
  assert.equal(mainRequests, signedReads);

  const promote = (id) => command('/studio-ota-promote', id);
  const latest = 'studio/windows/latest.json';
  await assert.rejects(promote(3), /recovery release asset is unavailable/);
  assert.equal(JSON.parse(objects.get('status/issues/30.json').bytes).operation, 'latest-promotion-failed');
  assert.ok((await (await promote(3)).json()).duplicate);
  temporarilyUnavailable = false;
  windowsBytes = makeZip(entries.map((e, i) => i === 0 ? { ...e, content: 'different installer' } : e));
  await assert.rejects(promote(4), /handoff does not match/);
  windowsBytes = recovery;
  const prefix = 'studio/windows/v' + version + '/';
  const manifestKey = prefix + 'release.json';
  const originalManifest = objects.get(manifestKey);
  bucket.put(manifestKey, JSON.stringify({ ...JSON.parse(originalManifest.bytes), releaseNotes: 'altered notes' }));
  await assert.rejects(promote(5), /signature verification failed/);
  objects.set(manifestKey, originalManifest);
  const packageKey = prefix + `Sthang-Studio-OTA-v${version}.zip`;
  const originalPackage = objects.get(packageKey);
  bucket.put(packageKey, zip(new Map([...payload, ['README.md', Buffer.from('unexpected')]])));
  await assert.rejects(promote(6), /file set/);
  objects.set(packageKey, originalPackage);
  assert.ok(!objects.has(latest));
  assert.equal((await promote(7)).status, 202);
  assert.equal(JSON.parse(objects.get(latest).bytes).version, version);
  assert.equal(JSON.parse(objects.get('status/issues/30.json').bytes).operation, 'latest-promoted');
});

test('health endpoint exposes only public signer identity', async () => {
  const response = await handleRequest(new Request('https://signer.sthang.app/health'), {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.keyId, 'studio-updates-ed25519-root-v1');
  assert.equal(JSON.stringify(body).includes('private'), false);
});
