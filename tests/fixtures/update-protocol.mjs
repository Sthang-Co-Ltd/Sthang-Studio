import crypto from 'node:crypto';
import { publicKeyHexFromKey } from '../../scripts/update-protocol.mjs';

export function keys() {
  const pair = crypto.generateKeyPairSync('ed25519');
  return {
    ...pair,
    publicKeyHex: publicKeyHexFromKey(pair.publicKey),
  };
}

export function trust(publicKeyHex, overrides = {}) {
  return {
    schemaVersion: 1,
    product: 'sthang-studio',
    platform: 'windows-x64',
    channel: 'preview',
    endpoint: 'https://updates.sthang.app/studio/windows/latest.json',
    keyId: 'studio-update-test-key',
    publicKeyHex,
    provisioned: true,
    brokerVersion: '1.0.0',
    ...overrides,
  };
}

export function macTrust(publicKeyHex, overrides = {}) {
  return trust(publicKeyHex, {
    platform: 'macos-arm64',
    endpoint: 'https://updates.sthang.app/studio/macos-arm64/latest.json',
    ...overrides,
  });
}

export function unsignedManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    product: 'sthang-studio',
    platform: 'windows-x64',
    channel: 'preview',
    version: '0.8.0',
    publishedAt: '2026-08-30T00:00:00.000Z',
    releaseNotes: 'Signed Studio update test.',
    package: {
      url: 'https://updates.sthang.app/studio/windows/v0.8.0/Sthang-Studio-OTA-v0.8.0.zip',
      sha256: 'a'.repeat(64),
      sizeBytes: 1024,
      unpackedSizeBytes: 4096,
    },
    compatibility: {
      minBrokerVersion: '1.0.0',
      stateSchema: 1,
      manualInstallerRequired: false,
    },
    setup: {
      strategy: 'npm-ci-and-local-timing',
      packageLockSha256: 'b'.repeat(64),
      pythonFiles: [
        { path: 'local-timing/requirements.txt', sha256: 'c'.repeat(64) },
        { path: 'local-timing/requirements-kfa.txt', sha256: 'd'.repeat(64) },
      ],
    },
    ...overrides,
  };
}

export function unsignedMacManifest(overrides = {}) {
  return unsignedManifest({
    schemaVersion: 2,
    platform: 'macos-arm64',
    source: {
      commit: '1'.repeat(40),
      tree: '2'.repeat(40),
      buildEvidenceSha256: '4'.repeat(64),
      derivedRuntimeManifestSha256: '3'.repeat(64),
    },
    package: {
      ...unsignedManifest().package,
      url: 'https://updates.sthang.app/studio/macos-arm64/v0.8.0/Sthang-Studio-OTA-macOS-Apple-Silicon-v0.8.0.zip',
    },
    compatibility: {
      ...unsignedManifest().compatibility,
      minMacos: '12.3',
      arch: 'arm64',
    },
    setup: {
      ...unsignedManifest().setup,
      strategy: 'macos-curated-runtime',
    },
    ...overrides,
  });
}
