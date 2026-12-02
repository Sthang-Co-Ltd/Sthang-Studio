const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const STUDIO_REPOSITORY = 'Sthang-Co-Ltd/Sthang-Studio';
export const STUDIO_REPOSITORY_ID = 1343890712;
export const STUDIO_SIGNING_ACTOR_LOGIN = 'SweepCoon';
export const STUDIO_SIGNING_ACTOR_ID = 230290682;
export const STUDIO_SIGNING_KEY_ID = 'studio-updates-ed25519-root-v1';
export const STUDIO_PUBLIC_KEY_HEX = '0e9ff5aaa1d9b3ea80887bd372d73fe83d5d7aaf51bfcfa09c3c07b1280cce5d';
export const STUDIO_UPDATE_HOST = 'updates.sthang.app';
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 4096;
export const MAX_UNPACKED_BYTES = 24 * 1024 * 1024;
const MAX_GITHUB_FEED_BYTES = 512 * 1024;
const MAX_CHECKSUM_BYTES = 2048;

const ALLOWED_TOP_LEVEL_FILES = new Set([
  '.env.example',
  'package.json',
  'package-lock.json',
  'INSTALL-NEW-PC.bat',
  'setup-windows.bat',
  'setup-local-timing-windows.bat',
  'run-windows.bat',
  'STOP-STHANG-STUDIO.bat',
  'STOP-KHMER-CAPTION-STUDIO.bat',
  'README.md',
  'LICENSE',
  'PRIVACY.md',
  'SECURITY.md',
  'SUPPORT.md',
  'THIRD_PARTY_NOTICES.md',
  'TRADEMARKS.md',
]);
const ALLOWED_ROOTS = ['apps/', 'packages/', 'local-timing/', 'scripts/', 'config/', '.sthang/'];
const MAC_ALLOWED_TOP_LEVEL_FILES = new Set([
  '.env.example',
  'package.json',
  'package-lock.json',
  'INSTALL-MACOS.sh',
  'setup-local-timing-macos.sh',
  'run-macos.sh',
  'README.md',
  'LICENSE',
  'PRIVACY.md',
  'SECURITY.md',
  'SUPPORT.md',
  'THIRD_PARTY_NOTICES.md',
  'TRADEMARKS.md',
  'docs/MACOS-COMPATIBILITY.md',
  'docs/OTA-UPDATES.md',
]);
const FORBIDDEN_PACKAGE_PARTS = new Set([
  'data', 'uploads', 'exports', 'node_modules', '.venv', '.timing-envs', '.timing-setup.lock', '.timing-transaction.json', '.timing-transaction.json.tmp', 'versions', 'updates', 'release-artifacts', '.env',
]);
const REQUIRED_PACKAGE_PATHS = new Set([
  'package.json',
  'package-lock.json',
  'config/update-trust-root.json',
  'scripts/update-protocol.mjs',
  'scripts/update-runtime.mjs',
  'scripts/launch-studio.ps1',
  'scripts/prepare-studio-update.ps1',
  'run-windows.bat',
]);
const REQUIRED_MAC_PACKAGE_PATHS = new Set([
  'package.json',
  'package-lock.json',
  'config/update-trust-root-macos.json',
  'scripts/update-protocol.mjs',
  'scripts/update-runtime.mjs',
  'scripts/launch-studio-macos.sh',
  'scripts/prepare-studio-update-macos.sh',
  'scripts/prepare-studio-update-macos.py',
  'INSTALL-MACOS.sh',
  'run-macos.sh',
  '.sthang/macos-release-build.json',
  '.sthang/macos-curated-runtime',
  '.sthang/macos-derived-runtime.json',
  'apps/server/dist/index.js',
  'apps/web/dist/index.html',
  'packages/shared/dist/index.js',
]);
const MAC_DERIVED_ROOTS = [
  'apps/server/dist/',
  'apps/web/dist/',
  'packages/shared/dist/',
];
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9]|lpt[1-9])$/i;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*))*))?$/;

class SignerError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SignerError';
    this.status = status;
  }
}

function json(value, status = 200) {
  return new Response(`${JSON.stringify(value)}\n`, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!value || typeof value !== 'object') throw new TypeError('Only JSON values can be canonicalized.');
  const entries = Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
}

function hex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(value) {
  if (typeof value !== 'string' || value.length % 2 || !/^[0-9a-f]+$/i.test(value)) throw new SignerError('Invalid hexadecimal value.');
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

async function sha256Hex(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

function compareBytes(left, right) {
  return left.byteLength === right.byteLength && constantTimeEqual(left, right);
}

async function readBoundedBody(request, maximumBytes) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > maximumBytes) throw new SignerError('Request body is too large.', 413);
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel().catch(() => {});
      throw new SignerError('Request body is too large.', 413);
    }
    chunks.push(value);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function readBoundedResponse(response, maximumBytes, label) {
  const length = Number(response.headers.get('content-length') || 0);
  if (length > maximumBytes) throw new SignerError(`${label} is too large.`, 413);
  if (!response.body) throw new SignerError(`${label} is unavailable.`, 502);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel().catch(() => {});
      throw new SignerError(`${label} is too large.`, 413);
    }
    chunks.push(value);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function verifyGithubWebhook(request, bodyBytes, secret) {
  if (typeof secret !== 'string' || secret.length < 24) throw new SignerError('Webhook verification is unavailable.', 503);
  const signature = request.headers.get('x-hub-signature-256') || '';
  if (!/^sha256=[0-9a-f]{64}$/i.test(signature)) throw new SignerError('Webhook signature is missing.', 401);
  const supplied = fromHex(signature.slice(7).toLowerCase());
  const key = await crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, bodyBytes));
  if (!constantTimeEqual(supplied, expected)) throw new SignerError('Webhook signature is invalid.', 401);
}

function safeJsonParse(bytes, label) {
  try {
    return JSON.parse(textDecoder.decode(bytes).replace(/^\uFEFF/, ''));
  } catch {
    throw new SignerError(`${label} is invalid.`);
  }
}

function exactVersion(value) {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) throw new SignerError('Studio release version is invalid.');
  return value;
}

function exactObjectKeys(value, expected, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SignerError(`${label} is invalid.`);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.join('\0') !== wanted.join('\0')) throw new SignerError(`${label} has unexpected fields.`);
  return value;
}

function unsignedDocument(value) {
  const copy = { ...value };
  delete copy.signature;
  return copy;
}

function strictBase64Bytes(value, label) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new SignerError(`${label} is invalid.`);
  }
  let binary;
  try { binary = atob(value); } catch { throw new SignerError(`${label} is invalid.`); }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  let roundTrip = '';
  for (const byte of bytes) roundTrip += String.fromCharCode(byte);
  if (btoa(roundTrip) !== value) throw new SignerError(`${label} is invalid.`);
  return bytes;
}

async function verifySignedDocument(value, label) {
  const signature = exactObjectKeys(value?.signature, ['algorithm', 'keyId', 'value'], `${label} signature`);
  if (signature.algorithm !== 'ed25519' || signature.keyId !== STUDIO_SIGNING_KEY_ID) throw new SignerError(`${label} signature identity is invalid.`);
  const signatureBytes = strictBase64Bytes(signature.value, `${label} signature`);
  if (signatureBytes.byteLength !== 64) throw new SignerError(`${label} signature is invalid.`);
  const publicKey = await crypto.subtle.importKey('raw', fromHex(STUDIO_PUBLIC_KEY_HEX), { name: 'Ed25519' }, false, ['verify']);
  const valid = await crypto.subtle.verify('Ed25519', publicKey, signatureBytes, textEncoder.encode(canonicalJson(unsignedDocument(value))));
  if (!valid) throw new SignerError(`${label} signature verification failed.`, 409);
}

function parsePrerelease(raw) {
  return raw ? raw.split('.').map((part) => /^\d+$/.test(part) ? Number(part) : part) : [];
}

export function compareStudioVersions(left, right) {
  const a = VERSION_PATTERN.exec(exactVersion(left));
  const b = VERSION_PATTERN.exec(exactVersion(right));
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference) return Math.sign(difference);
  }
  const leftPre = parsePrerelease(a[4]);
  const rightPre = parsePrerelease(b[4]);
  if (!leftPre.length && !rightPre.length) return 0;
  if (!leftPre.length) return 1;
  if (!rightPre.length) return -1;
  for (let index = 0; index < Math.max(leftPre.length, rightPre.length); index += 1) {
    const leftPart = leftPre[index];
    const rightPart = rightPre[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    if (typeof leftPart === 'number' && typeof rightPart === 'string') return -1;
    if (typeof leftPart === 'string' && typeof rightPart === 'number') return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function sanitizeReleaseNotes(value) {
  if (typeof value !== 'string') throw new SignerError('Release notes are invalid.');
  const normalized = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim();
  if (!normalized || normalized.length > 4000) throw new SignerError('Release notes are outside the supported bounds.');
  const lines = normalized.split('\n');
  if (lines.length > 40 || lines.some((line) => line.length > 240)) throw new SignerError('Release notes are outside the supported bounds.');
  return normalized;
}

function isAllowedPayloadPath(path) {
  return ALLOWED_TOP_LEVEL_FILES.has(path) || ALLOWED_ROOTS.some((root) => path.startsWith(root));
}

function assertSafeArchivePath(rawPath, { allowProtectedRuntimeState = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > 512) throw new SignerError('Archive contains an invalid path.');
  if (rawPath.includes('\\') || rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath) || rawPath.includes('//') || /[\u0000-\u001F\u007F]/.test(rawPath)) {
    throw new SignerError('Archive contains an unsafe path.');
  }
  const segments = rawPath.split('/').filter(Boolean);
  if (!segments.length || segments.some((segment) => segment === '.' || segment === '..')) throw new SignerError('Archive contains an unsafe path.');
  for (const segment of segments) {
    if (segment.includes(':') || /[ .]$/.test(segment)) throw new SignerError('Archive contains an unsafe Windows path.');
    const base = segment.split('.')[0];
    if (WINDOWS_RESERVED.test(base)) throw new SignerError('Archive contains a reserved Windows path.');
  }
  const lower = segments.map((segment) => segment.toLowerCase());
  if (!allowProtectedRuntimeState && lower.some((segment) => FORBIDDEN_PACKAGE_PARTS.has(segment) || /^\.venv\.(?:rollback|pending)-/.test(segment))) throw new SignerError('Archive contains protected runtime state.');
  return segments.join('/');
}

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

function u16(view, offset) {
  return view.getUint16(offset, true);
}
function u32(view, offset) {
  return view.getUint32(offset, true);
}

async function inflateRawBounded(bytes, expectedBytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > expectedBytes || total > MAX_UNPACKED_BYTES) {
      await reader.cancel().catch(() => {});
      throw new SignerError('Archive entry expands beyond its declared size.');
    }
    chunks.push(value);
  }
  if (total !== expectedBytes) throw new SignerError('Archive entry size is invalid.');
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function decodeZipName(decoder, bytes, start, end) {
  try { return decoder.decode(bytes.subarray(start, end)); }
  catch { throw new SignerError('Archive path encoding is invalid.'); }
}

export async function parseZip(inputBytes, { stripFirstSegment = false, allowProtectedRuntimeState = false, windowsRecovery = false } = {}) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  if (bytes.byteLength < 22 || bytes.byteLength > MAX_ARCHIVE_BYTES) throw new SignerError('Archive size is not supported.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minimum = Math.max(0, bytes.byteLength - 65557);
  let eocd = -1;
  for (let offset = bytes.byteLength - 22; offset >= minimum; offset -= 1) {
    if (u32(view, offset) === 0x06054B50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new SignerError('Archive directory is missing.');
  if (u16(view, eocd + 4) !== 0 || u16(view, eocd + 6) !== 0) throw new SignerError('Multi-disk archives are not supported.');
  const entryCount = u16(view, eocd + 10);
  const centralSize = u32(view, eocd + 12);
  const centralOffset = u32(view, eocd + 16);
  if (entryCount === 0xFFFF || centralSize === 0xFFFFFFFF || centralOffset === 0xFFFFFFFF) throw new SignerError('ZIP64 archives are not supported.');
  if (entryCount > MAX_ARCHIVE_ENTRIES || centralOffset + centralSize > eocd) throw new SignerError('Archive directory is invalid.');

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const entries = new Map();
  const lowerPaths = new Set();
  const directories = [];
  let offset = centralOffset;
  let totalUnpacked = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > bytes.byteLength || u32(view, offset) !== 0x02014B50) throw new SignerError('Archive directory entry is invalid.');
    const flags = u16(view, offset + 8);
    const method = u16(view, offset + 10);
    const expectedCrc = u32(view, offset + 16);
    const compressedSize = u32(view, offset + 20);
    const uncompressedSize = u32(view, offset + 24);
    const nameLength = u16(view, offset + 28);
    const extraLength = u16(view, offset + 30);
    const commentLength = u16(view, offset + 32);
    const externalAttributes = u32(view, offset + 38);
    const localOffset = u32(view, offset + 42);
    const unixMode = externalAttributes >>> 16;
    if (flags & (0x0001 | 0x0040 | 0x2000)) throw new SignerError('Encrypted ZIP entries are not supported.');
    if (![0, 8].includes(method)) throw new SignerError('Archive compression method is not supported.');
    if ((unixMode & 0xF000) === 0xA000) throw new SignerError('Archive symlinks are not supported.');
    if (compressedSize === 0xFFFFFFFF || uncompressedSize === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) throw new SignerError('ZIP64 entries are not supported.');
    if (uncompressedSize > MAX_UNPACKED_BYTES - totalUnpacked) throw new SignerError('Archive expands beyond the supported size.');

    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > bytes.byteLength) throw new SignerError('Archive entry metadata is invalid.');
    const rawName = decodeZipName(decoder, bytes, nameStart, nameEnd);
    offset = nameEnd + extraLength + commentLength;
    // Windows .NET ZipFile versions can store backslashes. Compare the raw local
    // and central names below, then use one canonical path for the source check.
    const name = windowsRecovery ? rawName.replaceAll('\\', '/') : rawName;
    const directory = name.endsWith('/');
    if (directory && !windowsRecovery) continue;
    let path = assertSafeArchivePath(name, { allowProtectedRuntimeState });
    if (stripFirstSegment) {
      const slash = path.indexOf('/');
      if (slash < 0) continue;
      path = assertSafeArchivePath(path.slice(slash + 1), { allowProtectedRuntimeState });
    }
    const lower = path.toLowerCase();
    if (lowerPaths.has(lower)) throw new SignerError('Archive contains duplicate paths.');
    lowerPaths.add(lower);

    if (localOffset + 30 > bytes.byteLength || u32(view, localOffset) !== 0x04034B50) throw new SignerError('Archive local entry is invalid.');
    const localFlags = u16(view, localOffset + 6);
    const localMethod = u16(view, localOffset + 8);
    const localNameLength = u16(view, localOffset + 26);
    const localExtraLength = u16(view, localOffset + 28);
    const localNameStart = localOffset + 30;
    const localNameEnd = localNameStart + localNameLength;
    if (localNameEnd + localExtraLength > bytes.byteLength) throw new SignerError('Archive local metadata is invalid.');
    const localName = decodeZipName(decoder, bytes, localNameStart, localNameEnd);
    if (localFlags !== flags || localMethod !== method || localName !== rawName) throw new SignerError('Archive local and central metadata do not match.');

    const dataStart = localNameEnd + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) throw new SignerError('Archive entry data is invalid.');
    const compressed = bytes.subarray(dataStart, dataEnd);
    const content = method === 0
      ? compressed.slice()
      : await inflateRawBounded(compressed, uncompressedSize);
    if (content.byteLength !== uncompressedSize || crc32(content) !== expectedCrc) throw new SignerError('Archive entry integrity check failed.');
    totalUnpacked += content.byteLength;
    if (directory) {
      if (content.length) throw new SignerError('Archive directory has unexpected content.');
      directories.push(path);
    } else {
      entries.set(path, content);
    }
  }

  if (directories.length) {
    const parents = new Set();
    for (const file of entries.keys()) {
      for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) {
        parents.add(file.slice(0, slash));
      }
    }
    if (directories.some((path) => !parents.has(path))) throw new SignerError('Unexpected directory in Windows recovery package.');
  }
  return { entries, totalUnpacked };
}

export function expectedPayload(sourceEntries) {
  const expected = new Map();
  for (const [path, bytes] of sourceEntries.entries()) {
    if (isAllowedPayloadPath(path)) expected.set(path, bytes);
  }
  return expected;
}

export function assertPackageMatchesSource(packageEntries, sourceEntries) {
  const expected = expectedPayload(sourceEntries);
  for (const required of REQUIRED_PACKAGE_PATHS) {
    if (!expected.has(required) || !packageEntries.has(required)) throw new SignerError(`Staged package is missing required source: ${required}.`);
  }
  if (expected.size !== packageEntries.size) throw new SignerError('Staged package file set does not match accepted source.');
  for (const [path, sourceBytes] of expected.entries()) {
    const packageBytes = packageEntries.get(path);
    if (!packageBytes || !compareBytes(packageBytes, sourceBytes)) throw new SignerError(`Staged package does not match accepted source at ${path}.`);
  }
}

function expectedMacTrackedPayload(sourceEntries) {
  const expected = new Map();
  for (const [path, bytes] of sourceEntries.entries()) {
    if (
      MAC_ALLOWED_TOP_LEVEL_FILES.has(path)
      || ALLOWED_ROOTS.some((root) => path.startsWith(root))
    ) expected.set(path, bytes);
  }
  return expected;
}

function sourceOwnedMacBuildEvidence(sourceEntries) {
  const bytes = sourceEntries.get('.sthang/macos-release-build.json');
  if (!bytes) throw new SignerError('Accepted Studio source is missing macOS release build evidence.', 409);
  const value = safeJsonParse(bytes, 'Accepted macOS release build evidence');
  exactObjectKeys(value, ['schemaVersion', 'packageLockSha256', 'files'], 'accepted macOS release build evidence');
  if (
    value.schemaVersion !== 1
    || !/^[0-9a-f]{64}$/.test(String(value.packageLockSha256 || ''))
    || !Array.isArray(value.files)
    || !value.files.length
  ) throw new SignerError('Accepted macOS release build evidence is invalid.', 409);
  const files = value.files.map((record) => {
    exactObjectKeys(record, ['path', 'size', 'sha256'], 'accepted macOS derived file evidence');
    if (
      typeof record.path !== 'string'
      || !MAC_DERIVED_ROOTS.some((root) => record.path.startsWith(root))
      || !Number.isSafeInteger(record.size)
      || record.size < 0
      || !/^[0-9a-f]{64}$/.test(String(record.sha256 || ''))
    ) throw new SignerError('Accepted macOS derived file evidence is invalid.', 409);
    return { path: record.path, size: record.size, sha256: record.sha256 };
  });
  const ordered = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (new Set(ordered.map((entry) => entry.path)).size !== ordered.length) {
    throw new SignerError('Accepted macOS release build evidence contains duplicate paths.', 409);
  }
  return { bytes, value: { ...value, files: ordered } };
}

export async function assertMacPackageMatchesSource(packageEntries, sourceEntries, { commit, tree }) {
  if (!/^[0-9a-f]{40}$/.test(String(commit || '')) || !/^[0-9a-f]{40}$/.test(String(tree || ''))) {
    throw new SignerError('Accepted macOS source identity is invalid.', 409);
  }
  const expected = expectedMacTrackedPayload(sourceEntries);
  for (const required of REQUIRED_MAC_PACKAGE_PATHS) {
    if (!packageEntries.has(required)) throw new SignerError(`Staged macOS package is missing required content: ${required}.`, 409);
  }
  for (const [path, sourceBytes] of expected.entries()) {
    const packageBytes = packageEntries.get(path);
    if (!packageBytes || !compareBytes(packageBytes, sourceBytes)) {
      throw new SignerError(`Staged macOS package does not match accepted source at ${path}.`, 409);
    }
  }

  const generatedPaths = new Set([
    '.sthang/macos-curated-runtime',
    '.sthang/macos-derived-runtime.json',
  ]);
  for (const path of packageEntries.keys()) {
    const derived = MAC_DERIVED_ROOTS.some((root) => path.startsWith(root));
    if (!expected.has(path) && !generatedPaths.has(path) && !derived) {
      throw new SignerError(`Staged macOS package contains unexpected content: ${path}.`, 409);
    }
  }
  if (textDecoder.decode(packageEntries.get('.sthang/macos-curated-runtime')).trim() !== 'production-runtime-v1') {
    throw new SignerError('Staged macOS package has an invalid curated-runtime marker.', 409);
  }

  const sourceLock = sourceEntries.get('package-lock.json');
  if (!sourceLock) throw new SignerError('Accepted Studio source is missing package-lock.json.', 409);
  const packageLockSha256 = await sha256Hex(sourceLock);
  const buildEvidence = sourceOwnedMacBuildEvidence(sourceEntries);
  if (buildEvidence.value.packageLockSha256 !== packageLockSha256) {
    throw new SignerError('Accepted macOS release build evidence does not match the accepted package lock.', 409);
  }
  const buildEvidenceSha256 = await sha256Hex(buildEvidence.bytes);
  const derivedBytes = packageEntries.get('.sthang/macos-derived-runtime.json');
  const derived = safeJsonParse(derivedBytes, 'Staged macOS derived-runtime manifest');
  exactObjectKeys(derived, [
    'schemaVersion', 'sourceCommit', 'sourceTree', 'packageLockSha256', 'buildEvidenceSha256', 'files',
  ], 'staged macOS derived-runtime manifest');
  if (
    derived.schemaVersion !== 2
    || derived.sourceCommit !== commit
    || derived.sourceTree !== tree
    || derived.packageLockSha256 !== packageLockSha256
    || derived.buildEvidenceSha256 !== buildEvidenceSha256
    || !Array.isArray(derived.files)
  ) throw new SignerError('Staged macOS derived-runtime identity does not match accepted source.', 409);

  const normalizedDerived = derived.files.map((record) => {
    exactObjectKeys(record, ['path', 'size', 'sha256'], 'staged macOS derived file record');
    return { path: record.path, size: record.size, sha256: record.sha256 };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (canonicalJson(normalizedDerived) !== canonicalJson(buildEvidence.value.files)) {
    throw new SignerError('Staged macOS derived runtime does not match source-owned release build evidence.', 409);
  }
  const evidencePaths = new Set();
  for (const record of buildEvidence.value.files) {
    evidencePaths.add(record.path);
    const bytes = packageEntries.get(record.path);
    if (
      !bytes
      || bytes.byteLength !== record.size
      || await sha256Hex(bytes) !== record.sha256
    ) throw new SignerError(`Staged macOS derived file failed source-owned verification: ${record.path}.`, 409);
  }
  for (const path of packageEntries.keys()) {
    if (MAC_DERIVED_ROOTS.some((root) => path.startsWith(root)) && !evidencePaths.has(path)) {
      throw new SignerError(`Staged macOS package contains an unapproved derived file: ${path}.`, 409);
    }
  }
  return {
    packageLockSha256,
    buildEvidenceSha256,
    derivedRuntimeManifestSha256: await sha256Hex(derivedBytes),
  };
}

export function acceptedMainFromAtom(atomText) {
  if (typeof atomText !== 'string' || atomText.length > MAX_GITHUB_FEED_BYTES) {
    throw new SignerError('Accepted Studio source identity is invalid.', 502);
  }
  const firstEntry = /<entry>[\s\S]*?<id>tag:github\.com,2008:Grit::Commit\/([0-9a-f]{40})<\/id>/i.exec(atomText);
  const sha = String(firstEntry?.[1] || '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new SignerError('Accepted Studio source identity is invalid.', 502);
  return sha;
}

async function acceptedMain() {
  const url = `https://github.com/${STUDIO_REPOSITORY}/commits/main.atom`;
  const response = await fetch(url, {
    headers: { 'user-agent': 'Sthang-Studio-OTA-Signer', 'cache-control': 'no-cache' },
    redirect: 'manual',
    cache: 'no-store',
  });
  if (!response.ok || new URL(response.url).hostname !== 'github.com') {
    throw new SignerError('Could not verify accepted Studio source.', 502);
  }
  const bytes = await readBoundedResponse(response, MAX_GITHUB_FEED_BYTES, 'Accepted Studio commit feed');
  return acceptedMainFromAtom(textDecoder.decode(bytes));
}

async function fetchCodeloadArchive(ref, label) {
  const url = new URL(`https://codeload.github.com/${STUDIO_REPOSITORY}/zip/${ref}`);
  if (url.protocol !== 'https:' || url.hostname !== 'codeload.github.com' || url.port || url.username || url.password) {
    throw new SignerError(`${label} location is not trusted.`, 502);
  }
  const response = await fetch(url, {
    headers: { 'user-agent': 'Sthang-Studio-OTA-Signer', 'cache-control': 'no-cache' },
    redirect: 'manual',
    cache: 'no-store',
  });
  if (!response.ok) throw new SignerError(`Could not retrieve ${label.toLowerCase()}.`, 502);
  return readBoundedResponse(response, MAX_ARCHIVE_BYTES, label);
}

async function fetchGithubArchive(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new SignerError('Accepted Studio source identity is invalid.', 502);
  return fetchCodeloadArchive(commit, 'Accepted Studio source archive');
}

async function requireMain(commit, message) {
  if (await acceptedMain() !== commit) throw new SignerError(message, 409);
}

async function sourceArchive(commit) {
  const bytes = await fetchGithubArchive(commit);
  // The public source tree may intentionally contain tracked runtime scaffolding
  // such as data/.gitkeep. It is safe evidence to inspect, but expectedPayload()
  // still excludes it and the staged OTA package parser still rejects it.
  const parsed = await parseZip(bytes, { stripFirstSegment: true, allowProtectedRuntimeState: true });
  return { ...parsed, archiveSha256: await sha256Hex(bytes) };
}

async function acceptedTree(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new SignerError('Accepted Studio source identity is invalid.', 502);
  const response = await fetch(`https://api.github.com/repos/${STUDIO_REPOSITORY}/git/commits/${commit}`, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'Sthang-Studio-OTA-Signer',
      'cache-control': 'no-cache',
    },
    redirect: 'manual',
    cache: 'no-store',
  });
  if (!response.ok || new URL(response.url).hostname !== 'api.github.com') {
    throw new SignerError('Could not verify the accepted Studio Git tree.', 502);
  }
  const bytes = await readBoundedResponse(response, 64 * 1024, 'Accepted Studio Git tree');
  const value = safeJsonParse(bytes, 'Accepted Studio Git tree');
  const tree = String(value?.tree?.sha || '').toLowerCase();
  if (String(value?.sha || '').toLowerCase() !== commit || !/^[0-9a-f]{40}$/.test(tree)) {
    throw new SignerError('Accepted Studio Git tree identity is invalid.', 502);
  }
  return tree;
}

function sourceText(entries, path) {
  const bytes = entries.get(path);
  if (!bytes) throw new SignerError(`Accepted Studio source is missing ${path}.`);
  return textDecoder.decode(bytes).replace(/^\uFEFF/, '');
}

function sourceJson(entries, path) {
  try { return JSON.parse(sourceText(entries, path)); }
  catch { throw new SignerError(`Accepted Studio source has invalid ${path}.`); }
}

export function assertExactSourceTree(candidateEntries, acceptedEntries, label = 'Source tree') {
  if (!(candidateEntries instanceof Map) || !(acceptedEntries instanceof Map) || candidateEntries.size !== acceptedEntries.size) {
    throw new SignerError(`${label} does not match accepted Studio source.`, 409);
  }
  for (const [path, acceptedBytes] of acceptedEntries.entries()) {
    const candidateBytes = candidateEntries.get(path);
    if (!candidateBytes || !compareBytes(candidateBytes, acceptedBytes)) {
      throw new SignerError(`${label} does not match accepted Studio source.`, 409);
    }
  }
}

export function releaseChecksum(text, expectedName) {
  if (typeof text !== 'string' || typeof expectedName !== 'string' || !expectedName || text.length > MAX_CHECKSUM_BYTES) {
    throw new SignerError('GitHub recovery checksum is invalid.', 409);
  }
  const match = /^([0-9a-f]{64})[ \t]+\*?([^\r\n]+)\r?\n?$/i.exec(text.trimEnd());
  if (!match || match[2] !== expectedName) throw new SignerError('GitHub recovery checksum is invalid.', 409);
  return match[1].toLowerCase();
}

async function fetchGithubReleaseAsset(version, name, maximumBytes) {
  exactVersion(version);
  if (typeof name !== 'string' || !/^[A-Za-z0-9._+-]+$/.test(name)) throw new SignerError('GitHub recovery asset name is invalid.', 409);
  const first = await fetch(`https://github.com/${STUDIO_REPOSITORY}/releases/download/v${version}/${name}`, {
    headers: { 'user-agent': 'Sthang-Studio-OTA-Signer', 'cache-control': 'no-cache' },
    redirect: 'manual',
    cache: 'no-store',
  });
  if (![301, 302, 303, 307, 308].includes(first.status)) {
    throw new SignerError(`The matching GitHub recovery release asset is unavailable: ${name}.`, 409);
  }
  let location;
  try { location = new URL(first.headers.get('location') || ''); } catch { throw new SignerError('GitHub recovery asset location is invalid.', 502); }
  if (location.protocol !== 'https:' || location.hostname !== 'release-assets.githubusercontent.com' || location.port || location.username || location.password) {
    throw new SignerError('GitHub recovery asset location is not trusted.', 502);
  }
  const response = await fetch(location, {
    headers: { 'user-agent': 'Sthang-Studio-OTA-Signer' },
    redirect: 'manual',
    cache: 'no-store',
  });
  if (!response.ok) throw new SignerError(`The matching GitHub recovery release asset is unavailable: ${name}.`, 409);
  return readBoundedResponse(response, maximumBytes, `GitHub recovery asset ${name}`);
}

function validateTrustRoot(entries, platform = 'windows-x64') {
  const macos = platform === 'macos-arm64';
  if (!macos && platform !== 'windows-x64') throw new SignerError('Accepted Studio trust root platform is invalid.', 409);
  const trustPath = macos ? 'config/update-trust-root-macos.json' : 'config/update-trust-root.json';
  const expectedEndpoint = macos
    ? 'https://updates.sthang.app/studio/macos-arm64/latest.json'
    : 'https://updates.sthang.app/studio/windows/latest.json';
  const trust = sourceJson(entries, trustPath);
  if (
    trust?.schemaVersion !== 1
    || trust?.product !== 'sthang-studio'
    || trust?.platform !== platform
    || trust?.channel !== 'preview'
    || trust?.endpoint !== expectedEndpoint
    || trust?.keyId !== STUDIO_SIGNING_KEY_ID
    || String(trust?.publicKeyHex || '').toLowerCase() !== STUDIO_PUBLIC_KEY_HEX
    || trust?.provisioned !== true
    || !VERSION_PATTERN.test(String(trust?.brokerVersion || ''))
  ) throw new SignerError('Accepted Studio trust root is not provisioned for this signer.', 409);
  return trust;
}

export async function buildManifest(sourceEntries, packageBytes, packageUnpackedSize, { publishedAt = new Date().toISOString() } = {}) {
  const packageJson = sourceJson(sourceEntries, 'package.json');
  const version = exactVersion(packageJson?.version);
  const trust = validateTrustRoot(sourceEntries);
  const notes = sanitizeReleaseNotes(sourceText(sourceEntries, `release-notes/v${version}.txt`));
  const pythonFiles = [...sourceEntries.keys()]
    .filter((path) => /^local-timing\/requirements(?:-[a-z0-9-]+)?\.txt$/.test(path))
    .sort();
  if (!pythonFiles.length || pythonFiles.length > 8) throw new SignerError('Accepted Python dependency declaration is invalid.');
  return {
    schemaVersion: 1,
    product: 'sthang-studio',
    platform: 'windows-x64',
    channel: 'preview',
    version,
    publishedAt,
    releaseNotes: notes,
    package: {
      url: `https://${STUDIO_UPDATE_HOST}/studio/windows/v${version}/Sthang-Studio-OTA-v${version}.zip`,
      sha256: await sha256Hex(packageBytes),
      sizeBytes: packageBytes.byteLength,
      unpackedSizeBytes: packageUnpackedSize,
    },
    compatibility: {
      minBrokerVersion: trust.brokerVersion,
      stateSchema: 1,
      manualInstallerRequired: false,
    },
    setup: {
      strategy: 'npm-ci-and-local-timing',
      packageLockSha256: await sha256Hex(sourceEntries.get('package-lock.json')),
      pythonFiles: await Promise.all(pythonFiles.map(async (path) => ({ path, sha256: await sha256Hex(sourceEntries.get(path)) }))),
    },
  };
}

export async function buildMacManifest(
  sourceEntries,
  packageEntries,
  packageBytes,
  packageUnpackedSize,
  { commit, tree, publishedAt = new Date().toISOString() } = {},
) {
  const packageJson = sourceJson(sourceEntries, 'package.json');
  const version = exactVersion(packageJson?.version);
  const trust = validateTrustRoot(sourceEntries, 'macos-arm64');
  const notes = sanitizeReleaseNotes(sourceText(sourceEntries, `release-notes/v${version}.txt`));
  const evidence = await assertMacPackageMatchesSource(packageEntries, sourceEntries, { commit, tree });
  const pythonFiles = [...sourceEntries.keys()]
    .filter((path) => /^local-timing\/requirements(?:-[a-z0-9-]+)?\.txt$/.test(path))
    .sort();
  if (!pythonFiles.length || pythonFiles.length > 8) throw new SignerError('Accepted Python dependency declaration is invalid.');
  return {
    schemaVersion: 2,
    product: 'sthang-studio',
    platform: 'macos-arm64',
    channel: 'preview',
    version,
    publishedAt,
    releaseNotes: notes,
    source: {
      commit,
      tree,
      buildEvidenceSha256: evidence.buildEvidenceSha256,
      derivedRuntimeManifestSha256: evidence.derivedRuntimeManifestSha256,
    },
    package: {
      url: `https://${STUDIO_UPDATE_HOST}/studio/macos-arm64/v${version}/Sthang-Studio-OTA-macOS-Apple-Silicon-v${version}.zip`,
      sha256: await sha256Hex(packageBytes),
      sizeBytes: packageBytes.byteLength,
      unpackedSizeBytes: packageUnpackedSize,
    },
    compatibility: {
      minBrokerVersion: trust.brokerVersion,
      stateSchema: 1,
      manualInstallerRequired: false,
      minMacos: '12.3',
      arch: 'arm64',
    },
    setup: {
      strategy: 'macos-curated-runtime',
      packageLockSha256: evidence.packageLockSha256,
      pythonFiles: await Promise.all(pythonFiles.map(async (path) => ({ path, sha256: await sha256Hex(sourceEntries.get(path)) }))),
    },
  };
}

function pemToDer(pem) {
  if (typeof pem !== 'string') throw new SignerError('Signing key is unavailable.', 503);
  const match = pem.match(/-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\r\n]+)-----END PRIVATE KEY-----/);
  if (!match) throw new SignerError('Signing key format is invalid.', 503);
  const base64 = match[1].replace(/\s+/g, '');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function signingKey(env) {
  const pem = await env.STUDIO_SIGNING_KEY.get();
  const privateKey = await crypto.subtle.importKey('pkcs8', pemToDer(pem), { name: 'Ed25519' }, false, ['sign']);
  const publicKey = await crypto.subtle.importKey('raw', fromHex(STUDIO_PUBLIC_KEY_HEX), { name: 'Ed25519' }, false, ['verify']);
  const challenge = textEncoder.encode('sthang-studio-ota-key-check-v1');
  const signature = await crypto.subtle.sign('Ed25519', privateKey, challenge);
  if (!await crypto.subtle.verify('Ed25519', publicKey, signature, challenge)) throw new SignerError('Signing key does not match the registered Studio public key.', 503);
  return privateKey;
}

async function privateSigningStage(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof SignerError)) {
      const name = error && typeof error === 'object' && 'name' in error ? String(error.name).slice(0, 80) : typeof error;
      const message = error && typeof error === 'object' && 'message' in error
        ? String(error.message).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240)
        : 'unexpected runtime failure';
      console.error(JSON.stringify({ event: 'studio-ota-private-signing-failure', stage, name, message }));
    }
    throw error;
  }
}

async function signerRuntimeStage(operationName, stage, operation) {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof SignerError)) {
      const name = error && typeof error === 'object' && 'name' in error ? String(error.name).slice(0, 80) : typeof error;
      const message = error && typeof error === 'object' && 'message' in error
        ? String(error.message).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240)
        : 'unexpected runtime failure';
      console.error(JSON.stringify({ event: 'studio-ota-runtime-failure', operation: operationName, stage, name, message }));
    }
    throw error;
  }
}

export async function signDocument(unsigned, key) {
  const payload = textEncoder.encode(canonicalJson(unsigned));
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', key, payload));
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  return {
    ...unsigned,
    signature: { algorithm: 'ed25519', keyId: STUDIO_SIGNING_KEY_ID, value: btoa(binary) },
  };
}

async function putCreateOrMatch(bucket, key, bytes, metadata = {}) {
  const existing = await bucket.get(key);
  if (existing) {
    const existingBytes = new Uint8Array(await existing.arrayBuffer());
    if (!compareBytes(existingBytes, bytes)) throw new SignerError('Immutable release object already exists with different bytes.', 409);
    return { reused: true };
  }
  const stored = await bucket.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: '*' },
    customMetadata: metadata,
  });
  if (!stored) {
    const raced = await bucket.get(key);
    if (!raced) throw new SignerError('Could not create immutable release object.', 409);
    const racedBytes = new Uint8Array(await raced.arrayBuffer());
    if (!compareBytes(racedBytes, bytes)) throw new SignerError('Immutable release object race produced different bytes.', 409);
  }
  return { reused: false };
}

function statusKey(issueNumber, platform = 'windows-x64') {
  return platform === 'macos-arm64'
    ? `status/issues/${issueNumber}.macos-arm64.json`
    : `status/issues/${issueNumber}.json`;
}

async function writeStatus(bucket, issueNumber, value, platform = 'windows-x64') {
  await bucket.put(statusKey(issueNumber, platform), `${JSON.stringify(value)}\n`, {
    httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' },
  });
}

async function stageObject(bucket, commit, platform = 'windows-x64') {
  const key = platform === 'macos-arm64'
    ? `staging/macos-arm64/${commit}/package.zip`
    : `staging/${commit}/package.zip`;
  const object = await bucket.get(key);
  if (!object) throw new SignerError('No staged OTA candidate exists for the current accepted main commit.', 409);
  if (object.size <= 0 || object.size > MAX_ARCHIVE_BYTES) throw new SignerError('Staged OTA candidate size is not supported.', 413);
  return { key, bytes: new Uint8Array(await object.arrayBuffer()) };
}

function authorizedIssueCommand(payload, command) {
  if (
    payload?.action !== 'created'
    || payload?.repository?.full_name !== STUDIO_REPOSITORY
    || payload?.repository?.id !== STUDIO_REPOSITORY_ID
    || payload?.issue?.state !== 'open'
    || Object.hasOwn(payload?.issue || {}, 'pull_request')
    || typeof payload?.issue?.title !== 'string'
    || !payload.issue.title.toLowerCase().startsWith('release:')
    || payload?.comment?.body !== command
    || payload?.comment?.user?.login !== STUDIO_SIGNING_ACTOR_LOGIN
    || payload?.comment?.user?.id !== STUDIO_SIGNING_ACTOR_ID
    || payload?.sender?.login !== STUDIO_SIGNING_ACTOR_LOGIN
    || payload?.sender?.id !== STUDIO_SIGNING_ACTOR_ID
    || !['OWNER', 'MEMBER'].includes(payload?.comment?.author_association)
    || !Number.isSafeInteger(payload?.issue?.number)
    || !Number.isSafeInteger(payload?.comment?.id)
  ) throw new SignerError('This issue comment is not an authorized Studio signing request.', 403);
  return {
    issueNumber: payload.issue.number,
    commentId: payload.comment.id,
    actor: payload.sender.login,
    actorId: payload.sender.id,
  };
}

export function releaseIssueCommand(payload) {
  return authorizedIssueCommand(payload, '/studio-ota-sign');
}

export function promotionIssueCommand(payload) {
  return authorizedIssueCommand(payload, '/studio-ota-promote');
}

export function macReleaseIssueCommand(payload) {
  return authorizedIssueCommand(payload, '/studio-ota-sign-macos');
}

export function macPromotionIssueCommand(payload) {
  return authorizedIssueCommand(payload, '/studio-ota-promote-macos');
}

async function processSigning(env, requestContext, deliveryId, platform = 'windows-x64') {
  const commit = await signerRuntimeStage('sign', 'accepted-main', () => acceptedMain());
  const staged = await signerRuntimeStage('sign', 'staged-package-load', () => stageObject(env.STUDIO_UPDATES, commit, platform));
  const work = [
    signerRuntimeStage('sign', 'accepted-source-archive', () => sourceArchive(commit)),
    signerRuntimeStage('sign', 'staged-package-zip', () => parseZip(staged.bytes)),
  ];
  if (platform === 'macos-arm64') work.push(signerRuntimeStage('sign', 'accepted-source-tree', () => acceptedTree(commit)));
  const [source, stagedZip, tree] = await Promise.all(work);
  const manifest = platform === 'macos-arm64'
    ? await signerRuntimeStage('sign', 'release-manifest-build', () => buildMacManifest(
      source.entries,
      stagedZip.entries,
      staged.bytes,
      stagedZip.totalUnpacked,
      { commit, tree },
    ))
    : await signerRuntimeStage('sign', 'release-manifest-build', async () => {
      assertPackageMatchesSource(stagedZip.entries, source.entries);
      return buildManifest(source.entries, staged.bytes, stagedZip.totalUnpacked);
    });

  await requireMain(commit, 'Accepted main changed before signing. Stage a new candidate from the new main commit.');
  const key = await privateSigningStage('key-import-and-self-check', () => signingKey(env));
  const signedManifest = await privateSigningStage('release-manifest-signature', () => signDocument(manifest, key));
  const signedManifestBytes = textEncoder.encode(`${JSON.stringify(signedManifest, null, 2)}\n`);
  const manifestSha256 = await sha256Hex(signedManifestBytes);
  const verifiedAt = new Date().toISOString();
  const attestationUnsigned = {
    schemaVersion: 1,
    product: 'sthang-studio',
    platform,
    channel: 'preview',
    operation: 'release-attestation',
    source: {
      repository: STUDIO_REPOSITORY,
      repositoryId: STUDIO_REPOSITORY_ID,
      commit,
      sourceArchiveSha256: source.archiveSha256,
      issueNumber: requestContext.issueNumber,
      commentId: requestContext.commentId,
      actor: requestContext.actor,
      actorId: requestContext.actorId,
      webhookDeliveryId: deliveryId,
    },
    version: manifest.version,
    manifestSha256,
    packageSha256: manifest.package.sha256,
    packageSizeBytes: manifest.package.sizeBytes,
    verifiedAt,
  };
  const attestation = await privateSigningStage('release-attestation-signature', () => signDocument(attestationUnsigned, key));
  const attestationBytes = textEncoder.encode(`${JSON.stringify(attestation, null, 2)}\n`);

  await requireMain(commit, 'Accepted main changed during signing. No immutable release objects were written.');
  const prefix = platform === 'macos-arm64'
    ? `studio/macos-arm64/v${manifest.version}`
    : `studio/windows/v${manifest.version}`;
  const packageName = platform === 'macos-arm64'
    ? `Sthang-Studio-OTA-macOS-Apple-Silicon-v${manifest.version}.zip`
    : `Sthang-Studio-OTA-v${manifest.version}.zip`;
  await putCreateOrMatch(env.STUDIO_UPDATES, `${prefix}/${packageName}`, staged.bytes, {
    sha256: manifest.package.sha256,
    sourceCommit: commit,
  });
  await putCreateOrMatch(env.STUDIO_UPDATES, `${prefix}/release.json`, signedManifestBytes, {
    sha256: manifestSha256,
    sourceCommit: commit,
  });
  await putCreateOrMatch(env.STUDIO_UPDATES, `${prefix}/release-attestation.json`, attestationBytes, {
    sourceCommit: commit,
  });

  const status = {
    schemaVersion: 1,
    product: 'sthang-studio',
    operation: 'release-signed',
    issueNumber: requestContext.issueNumber,
    version: manifest.version,
    sourceCommit: commit,
    manifestSha256,
    packageSha256: manifest.package.sha256,
    packageSizeBytes: manifest.package.sizeBytes,
    verifiedAt,
  };
  await writeStatus(env.STUDIO_UPDATES, requestContext.issueNumber, status, platform);
  return status;
}

async function bucketBytes(bucket, key, label, maximumBytes = MAX_ARCHIVE_BYTES) {
  const object = await bucket.get(key);
  if (!object) throw new SignerError(`${label} is unavailable.`, 409);
  if (object.size <= 0 || object.size > maximumBytes) throw new SignerError(`${label} size is invalid.`, 409);
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (bytes.byteLength <= 0 || bytes.byteLength > maximumBytes) throw new SignerError(`${label} size is invalid.`, 409);
  return { object, bytes };
}

async function fetchExactPublic(url, expectedBytes, label) {
  const response = await fetch(url, {
    headers: { 'cache-control': 'no-cache', 'user-agent': 'Sthang-Studio-OTA-Signer' },
    redirect: 'manual',
    cache: 'no-store',
  });
  if (!response.ok) throw new SignerError(`${label} is not publicly available.`, 502);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!compareBytes(bytes, expectedBytes)) throw new SignerError(`${label} does not match verified immutable bytes.`, 502);
}

function validateReleaseStatus(value, { issueNumber, commit, version, manifestSha256, packageSha256, packageSizeBytes }) {
  // A failed promotion replaces the issue's progress record, including on older
  // deployments. Only the independently verified signed objects authorize retry.
  if (value?.operation === 'latest-promotion-failed') {
    const failure = exactObjectKeys(value, [
      'schemaVersion', 'product', 'operation', 'issueNumber', 'message', 'failedAt',
    ], 'failed promotion status');
    if (failure.schemaVersion !== 1 || failure.product !== 'sthang-studio' || failure.issueNumber !== issueNumber
        || typeof failure.message !== 'string' || !Number.isFinite(Date.parse(failure.failedAt))) {
      throw new SignerError('Failed promotion status does not match the release issue.', 409);
    }
    return;
  }
  const status = exactObjectKeys(value, [
    'schemaVersion', 'product', 'operation', 'issueNumber', 'version', 'sourceCommit',
    'manifestSha256', 'packageSha256', 'packageSizeBytes', 'verifiedAt',
  ], 'release signing status');
  if (
    status.schemaVersion !== 1
    || status.product !== 'sthang-studio'
    || status.operation !== 'release-signed'
    || status.issueNumber !== issueNumber
    || status.version !== version
    || status.sourceCommit !== commit
    || status.manifestSha256 !== manifestSha256
    || status.packageSha256 !== packageSha256
    || status.packageSizeBytes !== packageSizeBytes
    || !Number.isFinite(Date.parse(status.verifiedAt))
  ) throw new SignerError('Release signing status does not match the current accepted release.', 409);
}

function validateAttestation(value, { issueNumber, commit, version, manifestSha256, packageSha256, packageSizeBytes, platform = 'windows-x64' }) {
  const attestation = exactObjectKeys(value, [
    'schemaVersion', 'product', 'platform', 'channel', 'operation', 'source', 'version',
    'manifestSha256', 'packageSha256', 'packageSizeBytes', 'verifiedAt', 'signature',
  ], 'release attestation');
  const source = exactObjectKeys(attestation.source, [
    'repository', 'repositoryId', 'commit', 'sourceArchiveSha256', 'issueNumber', 'commentId',
    'actor', 'actorId', 'webhookDeliveryId',
  ], 'release attestation source');
  if (
    attestation.schemaVersion !== 1
    || attestation.product !== 'sthang-studio'
    || attestation.platform !== platform
    || attestation.channel !== 'preview'
    || attestation.operation !== 'release-attestation'
    || attestation.version !== version
    || attestation.manifestSha256 !== manifestSha256
    || attestation.packageSha256 !== packageSha256
    || attestation.packageSizeBytes !== packageSizeBytes
    || !Number.isFinite(Date.parse(attestation.verifiedAt))
    || source.repository !== STUDIO_REPOSITORY
    || source.repositoryId !== STUDIO_REPOSITORY_ID
    || source.commit !== commit
    || source.issueNumber !== issueNumber
    || source.actor !== STUDIO_SIGNING_ACTOR_LOGIN
    || source.actorId !== STUDIO_SIGNING_ACTOR_ID
    || !/^[0-9a-f]{64}$/.test(source.sourceArchiveSha256)
  ) throw new SignerError('Release attestation does not match the current accepted release.', 409);
  return attestation;
}

function recoveryPayload(entries, sourceEntries, version, platform) {
  const windows = platform === 'windows-x64';
  const family = windows ? 'windows' : 'macos';
  const installer = windows ? 'Install Sthang Studio.bat' : 'Install Sthang Studio.command';
  const outer = `Sthang Studio ${version}/`;
  const files = `${outer}Sthang Studio Files/`;
  const actualInstaller = entries.get(outer + installer);
  const actualReadme = entries.get(outer + 'Read Me.txt');
  const template = `packaging/${family}/`;
  const expectedInstaller = sourceEntries.get(template + installer);
  const expectedReadme = sourceEntries.get(template + 'Read Me.txt');
  const normalized = (bytes) => textDecoder.decode(bytes).replace(/\r\n/g, '\n');
  if (!actualInstaller || !actualReadme || !expectedInstaller || !expectedReadme) {
    throw new SignerError('The GitHub recovery package is missing its installer or readme.', 409);
  }
  const versionedReadme = normalized(expectedReadme).replaceAll('{{VERSION}}', version);
  // PowerShell Set-Content -Encoding UTF8 adds one newline. Its UTF-8 BOM
  // depends on the PowerShell edition and TextDecoder removes it.
  const matches = windows
    ? compareBytes(actualInstaller, expectedInstaller) && normalized(actualReadme) === versionedReadme + '\n'
    : normalized(actualInstaller).trimEnd() === normalized(expectedInstaller).trimEnd()
      && normalized(actualReadme).trimEnd() === versionedReadme.trimEnd();
  if (!matches) throw new SignerError('The GitHub recovery handoff does not match accepted source.', 409);

  const payload = new Map();
  for (const [path, bytes] of entries) {
    if (path === outer + installer || path === outer + 'Read Me.txt') continue;
    if (!path.startsWith(files)) throw new SignerError('The GitHub recovery package contains unexpected content.', 409);
    payload.set(path.slice(files.length), bytes);
  }
  return payload;
}

export async function verifyWindowsRecoveryPackage(archiveBytes, sourceEntries, version) {
  const { entries } = await parseZip(archiveBytes, { windowsRecovery: true });
  const payload = recoveryPayload(entries, sourceEntries, version, 'windows-x64');
  const guide = 'docs/OTA-UPDATES.md';
  if (!sourceEntries.has(guide) || !payload.has(guide) || !compareBytes(payload.get(guide), sourceEntries.get(guide))) {
    throw new SignerError('The Windows recovery updater guide does not match accepted source.', 409);
  }
  payload.delete(guide);
  assertPackageMatchesSource(payload, sourceEntries);
}

async function verifyGithubRecoveryRelease(version, commit, platform = 'windows-x64') {
  const source = await sourceArchive(commit);
  const tagArchiveBytes = await fetchCodeloadArchive(`refs/tags/v${version}`, 'GitHub recovery tag archive');
  const tagged = await parseZip(tagArchiveBytes, { stripFirstSegment: true, allowProtectedRuntimeState: true });
  assertExactSourceTree(tagged.entries, source.entries, 'GitHub recovery tag');

  const pairs = platform === 'macos-arm64'
    ? [[`Sthang-Studio-macOS-Apple-Silicon-v${version}.zip`, `Sthang-Studio-macOS-Apple-Silicon-v${version}.zip.sha256`]]
    : [
      [`Sthang-Studio-Windows-v${version}.zip`, `Sthang-Studio-Windows-v${version}.zip.sha256`],
      [`Sthang-Studio-macOS-Apple-Silicon-v${version}.zip`, `Sthang-Studio-macOS-Apple-Silicon-v${version}.zip.sha256`],
    ];
  for (const [archiveName, checksumName] of pairs) {
    const [archiveBytes, checksumBytes] = await Promise.all([
      fetchGithubReleaseAsset(version, archiveName, MAX_ARCHIVE_BYTES),
      fetchGithubReleaseAsset(version, checksumName, MAX_CHECKSUM_BYTES),
    ]);
    const expected = releaseChecksum(textDecoder.decode(checksumBytes), archiveName);
    if (await sha256Hex(archiveBytes) !== expected) {
      throw new SignerError(`The matching GitHub recovery release asset is not verified: ${archiveName}.`, 409);
    }
    if (archiveName === `Sthang-Studio-Windows-v${version}.zip`) {
      await verifyWindowsRecoveryPackage(archiveBytes, source.entries, version);
    } else if (platform === 'macos-arm64') {
      const recovery = await parseZip(archiveBytes);
      const payload = recoveryPayload(recovery.entries, source.entries, version, platform);
      const tree = await acceptedTree(commit);
      await assertMacPackageMatchesSource(payload, source.entries, { commit, tree });
    }
  }
}

export function latestPointerDocument(version, manifestSha256, platform = 'windows-x64') {
  const checkedVersion = exactVersion(version);
  if (!/^[0-9a-f]{64}$/.test(manifestSha256)) throw new SignerError('Release manifest hash is invalid.');
  const base = platform === 'macos-arm64'
    ? 'studio/macos-arm64'
    : platform === 'windows-x64'
      ? 'studio/windows'
      : '';
  if (!base) throw new SignerError('Release platform is invalid.');
  return {
    schemaVersion: 1,
    product: 'sthang-studio',
    platform,
    channel: 'preview',
    version: checkedVersion,
    manifestUrl: `https://${STUDIO_UPDATE_HOST}/${base}/v${checkedVersion}/release.json`,
    manifestSha256,
  };
}

async function validateExistingLatest(bytes, platform = 'windows-x64') {
  const pointer = safeJsonParse(bytes, 'Current latest pointer');
  exactObjectKeys(pointer, [
    'schemaVersion', 'product', 'platform', 'channel', 'version', 'manifestUrl', 'manifestSha256', 'signature',
  ], 'current latest pointer');
  await verifySignedDocument(pointer, 'Current latest pointer');
  const version = exactVersion(pointer.version);
  const base = platform === 'macos-arm64' ? 'studio/macos-arm64' : 'studio/windows';
  if (
    pointer.schemaVersion !== 1
    || pointer.product !== 'sthang-studio'
    || pointer.platform !== platform
    || pointer.channel !== 'preview'
    || pointer.manifestUrl !== `https://${STUDIO_UPDATE_HOST}/${base}/v${version}/release.json`
    || !/^[0-9a-f]{64}$/.test(pointer.manifestSha256)
  ) throw new SignerError('Current latest pointer identity is invalid.', 409);
  return pointer;
}

export async function putLatestPointerConditional(bucket, key, bytes, {
  previous = null,
  httpMetadata,
  customMetadata,
} = {}) {
  const stored = await bucket.put(key, bytes, {
    onlyIf: previous
      ? { etagMatches: String(previous.etag || '') }
      : { etagDoesNotMatch: '*' },
    httpMetadata,
    customMetadata,
  });
  if (!stored) throw new SignerError('The latest pointer changed during promotion. Verify the newer state before retrying.', 409);
  return stored;
}

export async function restoreLatestPointerConditional(bucket, key, previous, previousBytes, promoted) {
  if (!previous || !previousBytes || !promoted?.etag) return false;
  const restored = await bucket.put(key, previousBytes, {
    onlyIf: { etagMatches: promoted.etag },
    httpMetadata: previous.httpMetadata || { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' },
    customMetadata: previous.customMetadata,
  });
  return Boolean(restored);
}

// R2's Workers binding supports conditional put(), but delete() has no ETag
// condition. An unconditional delete after a failed first promotion could remove
// another request's newer pointer. A conditional inactive marker makes clients
// reject the offer, while retaining a safe compare-and-swap retry path.
const INACTIVE_LATEST_STATE = 'inactive-first-promotion';
const INACTIVE_LATEST_METADATA = 'studioLatestState';
function inactiveLatestBytes(platform) {
  if (platform !== 'windows-x64' && platform !== 'macos-arm64') {
    throw new SignerError('The Studio update platform is not supported.', 409);
  }
  return textEncoder.encode(`${JSON.stringify({
    product: 'sthang-studio', platform, status: INACTIVE_LATEST_STATE,
  })}\n`);
}

export function isInactiveLatestPointer(previous, bytes, platform) {
  return previous?.customMetadata?.[INACTIVE_LATEST_METADATA] === INACTIVE_LATEST_STATE
    && compareBytes(bytes, inactiveLatestBytes(platform));
}

export async function inactivateFirstLatestPointerConditional(bucket, key, promoted, platform) {
  if (!promoted?.etag) return false;
  const inactive = await bucket.put(key, inactiveLatestBytes(platform), {
    onlyIf: { etagMatches: promoted.etag },
    httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' },
    customMetadata: { [INACTIVE_LATEST_METADATA]: INACTIVE_LATEST_STATE },
  });
  return Boolean(inactive);
}

export async function publishLatestPointerVerified(bucket, key, pointerBytes, {
  previous = null,
  previousBytes = null,
  platform,
  httpMetadata,
  customMetadata,
  verifyPublished,
}) {
  if (typeof verifyPublished !== 'function') throw new SignerError('Latest-pointer verification is required.', 409);
  const promoted = await putLatestPointerConditional(bucket, key, pointerBytes, {
    previous, httpMetadata, customMetadata,
  });
  try {
    await verifyPublished();
  } catch (error) {
    let compensated = false;
    try {
      compensated = previousBytes
        ? await restoreLatestPointerConditional(bucket, key, previous, previousBytes, promoted)
        : await inactivateFirstLatestPointerConditional(bucket, key, promoted, platform);
    } catch { /* A failed conditional recovery must be reported as unresolved. */ }
    if (!compensated) {
      throw new SignerError('Public latest-pointer verification failed and safe recovery could not be confirmed. Manual review is required.', 502);
    }
    throw error;
  }
  return promoted;
}

async function verifyPromotionEvidence(env, requestContext, platform = 'windows-x64') {
  const commit = await acceptedMain();
  const source = await sourceArchive(commit);
  const version = exactVersion(sourceJson(source.entries, 'package.json')?.version);
  const prefix = platform === 'macos-arm64' ? `studio/macos-arm64/v${version}` : `studio/windows/v${version}`;
  const packageName = platform === 'macos-arm64'
    ? `Sthang-Studio-OTA-macOS-Apple-Silicon-v${version}.zip`
    : `Sthang-Studio-OTA-v${version}.zip`;
  const [statusObject, packageObject, manifestObject, attestationObject] = await Promise.all([
    bucketBytes(env.STUDIO_UPDATES, statusKey(requestContext.issueNumber, platform), 'Release signing status', 32 * 1024),
    bucketBytes(env.STUDIO_UPDATES, `${prefix}/${packageName}`, 'Immutable OTA package'),
    bucketBytes(env.STUDIO_UPDATES, `${prefix}/release.json`, 'Signed release manifest', 64 * 1024),
    bucketBytes(env.STUDIO_UPDATES, `${prefix}/release-attestation.json`, 'Signed release attestation', 64 * 1024),
  ]);
  const manifestSha256 = await sha256Hex(manifestObject.bytes);
  const packageSha256 = await sha256Hex(packageObject.bytes);
  const packageSizeBytes = packageObject.bytes.byteLength;
  validateReleaseStatus(safeJsonParse(statusObject.bytes, 'Release signing status'), {
    issueNumber: requestContext.issueNumber, commit, version, manifestSha256, packageSha256, packageSizeBytes,
  });
  const packageZip = await parseZip(packageObject.bytes);
  const tree = platform === 'macos-arm64' ? await acceptedTree(commit) : '';
  if (platform === 'macos-arm64') await assertMacPackageMatchesSource(packageZip.entries, source.entries, { commit, tree });
  else assertPackageMatchesSource(packageZip.entries, source.entries);

  const manifest = safeJsonParse(manifestObject.bytes, 'Signed release manifest');
  await verifySignedDocument(manifest, 'Signed release manifest');
  const expectedManifest = platform === 'macos-arm64'
    ? await buildMacManifest(source.entries, packageZip.entries, packageObject.bytes, packageZip.totalUnpacked, { commit, tree, publishedAt: manifest.publishedAt })
    : await buildManifest(source.entries, packageObject.bytes, packageZip.totalUnpacked, { publishedAt: manifest.publishedAt });
  if (canonicalJson(unsignedDocument(manifest)) !== canonicalJson(expectedManifest)) {
    throw new SignerError('Signed release manifest does not match current accepted source and package.', 409);
  }

  const attestation = safeJsonParse(attestationObject.bytes, 'Signed release attestation');
  await verifySignedDocument(attestation, 'Signed release attestation');
  validateAttestation(attestation, {
    issueNumber: requestContext.issueNumber,
    commit,
    version,
    manifestSha256,
    packageSha256,
    packageSizeBytes,
    platform,
  });

  await verifyGithubRecoveryRelease(version, commit, platform);
  await Promise.all([
    fetchExactPublic(`https://${STUDIO_UPDATE_HOST}/${prefix}/release.json`, manifestObject.bytes, 'Public immutable release manifest'),
    fetchExactPublic(`https://${STUDIO_UPDATE_HOST}/${prefix}/${packageName}`, packageObject.bytes, 'Public immutable OTA package'),
    fetchExactPublic(`https://${STUDIO_UPDATE_HOST}/${prefix}/release-attestation.json`, attestationObject.bytes, 'Public immutable release attestation'),
  ]);
  return { commit, version, manifest, manifestBytes: manifestObject.bytes, manifestSha256, packageSha256 };
}

async function processPromotion(env, requestContext, deliveryId, platform = 'windows-x64') {
  const evidence = await verifyPromotionEvidence(env, requestContext, platform);
  const latestKey = platform === 'macos-arm64' ? 'studio/macos-arm64/latest.json' : 'studio/windows/latest.json';
  const previous = await env.STUDIO_UPDATES.get(latestKey);
  let previousBytes = null;
  if (previous) {
    previousBytes = new Uint8Array(await previous.arrayBuffer());
    if (!isInactiveLatestPointer(previous, previousBytes, platform)) {
      const current = await validateExistingLatest(previousBytes, platform);
      if (compareStudioVersions(evidence.version, current.version) <= 0) {
        throw new SignerError('The latest pointer may only advance to a newer verified version.', 409);
      }
    }
  }

  await requireMain(evidence.commit, 'Accepted main changed before latest-pointer signing. Verify the new accepted release first.');
  const key = await privateSigningStage('latest-key-import-and-self-check', () => signingKey(env));
  const signedPointer = await privateSigningStage('latest-pointer-signature', () => signDocument(latestPointerDocument(evidence.version, evidence.manifestSha256, platform), key));
  const pointerBytes = textEncoder.encode(`${JSON.stringify(signedPointer, null, 2)}\n`);
  const latestSha256 = await sha256Hex(pointerBytes);
  await requireMain(evidence.commit, 'Accepted main changed during latest-pointer promotion. No pointer was written.');

  await publishLatestPointerVerified(env.STUDIO_UPDATES, latestKey, pointerBytes, {
    previous,
    previousBytes,
    platform,
    httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' },
    customMetadata: { sourceCommit: evidence.commit, manifestSha256: evidence.manifestSha256, deliveryId },
    verifyPublished: async () => {
      const stored = await bucketBytes(env.STUDIO_UPDATES, latestKey, 'Promoted latest pointer', 32 * 1024);
      if (!compareBytes(stored.bytes, pointerBytes)) throw new SignerError('Promoted latest pointer bytes could not be verified.', 502);
      await validateExistingLatest(stored.bytes, platform);
      const publicLatest = platform === 'macos-arm64'
        ? `https://${STUDIO_UPDATE_HOST}/studio/macos-arm64/latest.json`
        : `https://${STUDIO_UPDATE_HOST}/studio/windows/latest.json`;
      await fetchExactPublic(publicLatest, pointerBytes, 'Public latest pointer');
    },
  });

  const status = {
    schemaVersion: 1,
    product: 'sthang-studio',
    operation: 'latest-promoted',
    issueNumber: requestContext.issueNumber,
    version: evidence.version,
    sourceCommit: evidence.commit,
    manifestSha256: evidence.manifestSha256,
    latestSha256,
    promotedAt: new Date().toISOString(),
  };
  await writeStatus(env.STUDIO_UPDATES, requestContext.issueNumber, status, platform);
  return status;
}

async function legacyDeliveryCutoff(bucket) {
  // Old receipts are keyed only by delivery, with no comment-ID index. Find
  // the newest such delivery once, using R2 object metadata only. A command
  // authored after it cannot be in that history.
  const key = 'audit/comment-index-cutover.json';
  let cutoff = await bucket.get(key);
  if (!cutoff) {
    let cursor;
    let latest = 0;
    do {
      const page = await bucket.list({ prefix: 'audit/webhook/', cursor });
      for (const object of page.objects) {
        if (!object.key.endsWith('.result.json')) latest = Math.max(latest, object.uploaded.getTime());
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (!Number.isSafeInteger(latest)) throw new SignerError('Webhook receipt history is unavailable.', 503);
    const stored = await bucket.put(key, JSON.stringify(latest), { onlyIf: { etagDoesNotMatch: '*' } });
    if (stored) return latest;
    cutoff = await bucket.get(key);
  }
  const time = await cutoff?.json();
  if (!Number.isSafeInteger(time) || time < 0) throw new SignerError('Webhook receipt history is unavailable.', 503);
  return time;
}

async function handleWebhook(request, env) {
  const bodyBytes = await readBoundedBody(request, MAX_WEBHOOK_BYTES);
  await verifyGithubWebhook(request, bodyBytes, env.STUDIO_GITHUB_WEBHOOK_SECRET);
  const event = request.headers.get('x-github-event') || '';
  const deliveryId = (request.headers.get('x-github-delivery') || '').toLowerCase();
  if (!/^[0-9a-f-]{20,80}$/.test(deliveryId)) throw new SignerError('Webhook delivery identity is invalid.', 400);
  if (event === 'ping') return json({ ok: true, service: 'sthang-studio-ota-signer' });
  if (event !== 'issue_comment') return json({ ok: true, ignored: true });

  const payload = safeJsonParse(bodyBytes, 'Webhook payload');
  const command = payload?.comment?.body;
  const operation = command === '/studio-ota-sign'
    ? { action: 'sign', platform: 'windows-x64' }
    : command === '/studio-ota-promote'
      ? { action: 'promote', platform: 'windows-x64' }
      : command === '/studio-ota-sign-macos'
        ? { action: 'sign', platform: 'macos-arm64' }
        : command === '/studio-ota-promote-macos'
          ? { action: 'promote', platform: 'macos-arm64' }
          : null;
  if (!operation) throw new SignerError('This issue comment is not an authorized Studio signing request.', 403);
  const context = operation.platform === 'macos-arm64'
    ? operation.action === 'sign' ? macReleaseIssueCommand(payload) : macPromotionIssueCommand(payload)
    : operation.action === 'sign' ? releaseIssueCommand(payload) : promotionIssueCommand(payload);
  const cutoff = await legacyDeliveryCutoff(env.STUDIO_UPDATES);
  if (cutoff && !(Date.parse(payload.comment.created_at) > cutoff)) {
    throw new SignerError('Submit a fresh owner comment after the previous signer delivery.', 409);
  }
  const replayKey = `audit/webhook/${deliveryId}.json`;
  const replayBytes = textEncoder.encode(`${JSON.stringify({ receivedAt: new Date().toISOString(), issueNumber: context.issueNumber, commentId: context.commentId })}\n`);
  const createOnce = {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  };
  if (!await env.STUDIO_UPDATES.put(`audit/comments/${context.commentId}.json`, replayBytes, createOnce)
      || !await env.STUDIO_UPDATES.put(replayKey, replayBytes, createOnce)) {
    return json({ ok: true, duplicate: true }, 202);
  }

  try {
    const status = operation.action === 'sign'
      ? await processSigning(env, context, deliveryId, operation.platform)
      : await processPromotion(env, context, deliveryId, operation.platform);
    await putCreateOrMatch(env.STUDIO_UPDATES, `audit/webhook/${deliveryId}.result.json`, textEncoder.encode(`${JSON.stringify(status)}\n`));
    return json({ ok: true, accepted: true, version: status.version }, 202);
  } catch (error) {
    const message = error instanceof SignerError ? error.message : operation.action === 'sign' ? 'Signing request failed.' : 'Latest-pointer promotion failed.';
    const status = {
      schemaVersion: 1,
      product: 'sthang-studio',
      operation: operation.action === 'sign' ? 'release-signing-failed' : 'latest-promotion-failed',
      issueNumber: context.issueNumber,
      message,
      failedAt: new Date().toISOString(),
    };
    await writeStatus(env.STUDIO_UPDATES, context.issueNumber, status, operation.platform).catch(() => {});
    await putCreateOrMatch(env.STUDIO_UPDATES, `audit/webhook/${deliveryId}.result.json`, textEncoder.encode(`${JSON.stringify(status)}\n`)).catch(() => {});
    throw error;
  }
}

async function readPublicStatus(env, issueNumber, platform = 'windows-x64') {
  const object = await env.STUDIO_UPDATES.get(statusKey(issueNumber, platform));
  if (!object) return json({ ok: true, status: 'none' }, 404);
  return new Response(object.body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/health') {
    return json({ ok: true, service: 'sthang-studio-ota-signer', keyId: STUDIO_SIGNING_KEY_ID });
  }
  const statusMatch = /^\/v1\/studio\/issues\/(\d+)\/latest$/.exec(url.pathname);
  if (request.method === 'GET' && statusMatch) return readPublicStatus(env, Number(statusMatch[1]));
  const macStatusMatch = /^\/v1\/studio\/issues\/(\d+)\/macos-arm64\/latest$/.exec(url.pathname);
  if (request.method === 'GET' && macStatusMatch) return readPublicStatus(env, Number(macStatusMatch[1]), 'macos-arm64');
  if (request.method === 'POST' && url.pathname === '/github/webhook') return handleWebhook(request, env);
  return json({ ok: false, error: 'Not found.' }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      const status = error instanceof SignerError ? error.status : 500;
      const message = error instanceof SignerError ? error.message : 'Signing service request failed.';
      return json({ ok: false, error: message }, status);
    }
  },
};
