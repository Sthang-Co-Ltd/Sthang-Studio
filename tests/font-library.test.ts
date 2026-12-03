import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { DEFAULT_CAPTION_APPEARANCE } from '@kcs/shared';

let root = '';
let config: { userFontDir: string };
let fontLibrary: typeof import('../apps/server/src/services/font-library.js');

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sthang-font-library-'));
  process.env.STHANG_STUDIO_STATE_ROOT = root;
  process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
  if (process.platform === 'win32') {
    process.env.WINDIR = path.join(root, 'Windows');
    process.env.LOCALAPPDATA = path.join(root, 'LocalAppData');
  }
  config = (await import('../apps/server/src/config.js')).config;
  fontLibrary = await import('../apps/server/src/services/font-library.js');
});

after(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

function utf16be(value: string) {
  const result = Buffer.alloc(value.length * 2);
  for (let index = 0; index < value.length; index += 1) result.writeUInt16BE(value.charCodeAt(index), index * 2);
  return result;
}

function nameTable(family: string, subfamily: string) {
  const familyBytes = utf16be(family);
  const subfamilyBytes = utf16be(subfamily);
  const count = 2;
  const storageOffset = 6 + count * 12;
  const result = Buffer.alloc(storageOffset + familyBytes.length + subfamilyBytes.length);
  result.writeUInt16BE(0, 0);
  result.writeUInt16BE(count, 2);
  result.writeUInt16BE(storageOffset, 4);
  const records = [
    { nameId: 1, bytes: familyBytes, offset: 0 },
    { nameId: 2, bytes: subfamilyBytes, offset: familyBytes.length },
  ];
  records.forEach((record, index) => {
    const at = 6 + index * 12;
    result.writeUInt16BE(3, at);
    result.writeUInt16BE(1, at + 2);
    result.writeUInt16BE(0x0409, at + 4);
    result.writeUInt16BE(record.nameId, at + 6);
    result.writeUInt16BE(record.bytes.length, at + 8);
    result.writeUInt16BE(record.offset, at + 10);
    record.bytes.copy(result, storageOffset + record.offset);
  });
  return result;
}

function cmapFormat12(start: number, end: number) {
  const result = Buffer.alloc(40);
  result.writeUInt16BE(0, 0);
  result.writeUInt16BE(1, 2);
  result.writeUInt16BE(3, 4);
  result.writeUInt16BE(10, 6);
  result.writeUInt32BE(12, 8);
  result.writeUInt16BE(12, 12);
  result.writeUInt16BE(0, 14);
  result.writeUInt32BE(28, 16);
  result.writeUInt32BE(0, 20);
  result.writeUInt32BE(1, 24);
  result.writeUInt32BE(start, 28);
  result.writeUInt32BE(end, 32);
  result.writeUInt32BE(1, 36);
  return result;
}

function syntheticFont(options: { family: string; subfamily?: string; weight?: number; khmer?: boolean }) {
  const os2 = Buffer.alloc(64);
  os2.writeUInt16BE(options.weight ?? 400, 4);
  const tables = new Map<string, Buffer>([
    ['name', nameTable(options.family, options.subfamily || 'Regular')],
    ['cmap', cmapFormat12(options.khmer === false ? 0x20 : 0x1780, options.khmer === false ? 0x7e : 0x17ff)],
    ['OS/2', os2],
    ['GSUB', Buffer.from([0, 1, 0, 0])],
    ['GPOS', Buffer.from([0, 1, 0, 0])],
    ['glyf', Buffer.alloc(4)],
    ['loca', Buffer.alloc(4)],
  ]);
  const recordsBytes = tables.size * 16;
  let cursor = 12 + recordsBytes;
  const entries: Array<{ tag: string; data: Buffer; offset: number }> = [];
  for (const [tag, data] of tables) {
    cursor = Math.ceil(cursor / 4) * 4;
    entries.push({ tag, data, offset: cursor });
    cursor += data.length;
  }
  const result = Buffer.alloc(cursor);
  result.writeUInt32BE(0x00010000, 0);
  result.writeUInt16BE(tables.size, 4);
  entries.forEach((entry, index) => {
    const record = 12 + index * 16;
    result.write(entry.tag, record, 4, 'latin1');
    result.writeUInt32BE(0, record + 4);
    result.writeUInt32BE(entry.offset, record + 8);
    result.writeUInt32BE(entry.data.length, record + 12);
    entry.data.copy(result, entry.offset);
  });
  return result;
}

test('preview caches only source geometry and ASS support while each request resolves its selected family and weight', async (t) => {
  const { probeCaptionPreviewCapabilities, invalidateVideoExportCapabilityCache } = await import('../apps/server/src/services/video-export.js');
  const { CaptionFontUnavailableError, preparePreviewFonts } = await import('../apps/server/src/services/caption-renderer.js');
  const imported = await fontLibrary.importCaptionFonts(['One', 'Two'].map((name) => ({
    originalName: name + '.ttf', buffer: syntheticFont({ family: 'Studio Probe ' + name }),
  })));
  t.after(async () => {
    const remaining = await fontLibrary.discoverCaptionFonts();
    for (const face of remaining.filter((f) => imported.imported.includes(f.name))) await fontLibrary.removeImportedCaptionFont(face.id!);
  });
  const calls: string[][] = [];
  let disk = 0;
  t.mock.method(fs, 'statfs', () => { disk++; throw new Error('unexpected disk probe'); });
  const spawn = childProcess.spawn;
  const hook = t.mock.method(childProcess, 'spawn', (_exe: string, args: string[], options: childProcess.SpawnOptions) => {
    calls.push(args);
    const stdout = args.includes('-show_entries') ? JSON.stringify({ streams: [{ width: 320, height: 240,
      sample_aspect_ratio: '2:1', side_data_list: [{ rotation: -90 }] }] }) : 'fontsdir shaping complex';
    return spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', stdout], options);
  });
  syncBuiltinESMExports();
  try {
    const project = { id: 'narrow', media: { filename: 'synthetic.mp4', size: 12 } } as Parameters<typeof probeCaptionPreviewCapabilities>[0];
    const first = { ...DEFAULT_CAPTION_APPEARANCE, fontFamily: 'Studio Probe One', bold: false };
    const second = { ...first, fontFamily: 'Studio Probe Two' };
    const a = await probeCaptionPreviewCapabilities(project, first);
    const b = await probeCaptionPreviewCapabilities(project, second);
    assert.deepEqual(a.source, { displayWidth: 240, displayHeight: 640, sampleAspectRatio: 2, rotation: 270 });
    assert.equal(a.subtitlesFilter, true);
    assert.deepEqual([a.fonts[0].name, b.fonts[0].name], [first.fontFamily, second.fontFamily]);
    await assert.rejects(probeCaptionPreviewCapabilities(project, { ...second, bold: true }), CaptionFontUnavailableError);
    assert.equal(calls.length, 2);
    invalidateVideoExportCapabilityCache();
    await probeCaptionPreviewCapabilities(project, second);
    await probeCaptionPreviewCapabilities(project, second, true);
    await probeCaptionPreviewCapabilities({ ...project, media: { ...project.media, size: 13 } }, second);
    assert.equal(calls.filter((args) => args.includes('filter=ass')).length, 4);
    assert.equal(calls.filter((args) => args.includes('-select_streams')).length, 4);
    assert.equal(calls.length, 8);
    assert.equal(disk, 0);
    const removed = (await fontLibrary.discoverCaptionFonts()).find((face) => face.name === second.fontFamily)!;
    await fs.unlink(removed.regularPath);
    await assert.rejects(preparePreviewFonts(path.join(root, 'missing-font'), second), CaptionFontUnavailableError);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('preview serves the last system inventory during refresh and explicit system invalidation retires that scan', async (t) => {
  t.mock.method(os, 'homedir', () => root);
  const directory = path.join(root, process.platform === 'win32' ? 'Windows/Fonts' : process.platform === 'darwin' ? 'Library/Fonts' : '.fonts');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'system.ttf'), syntheticFont({ family: 'Studio Test System' }));
  fontLibrary.invalidateCaptionFontCache({ system: true });
  const first = await fontLibrary.discoverCaptionFonts();
  assert.ok(first.some((face) => face.name === 'Studio Test System'));
  const realTime = Date.now();
  t.mock.method(Date, 'now', () => realTime + 5 * 60_000 + 1);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = fs.readdir.bind(fs);
  let hold = true;
  const hook = t.mock.method(fs, 'readdir', async (dir, options) => {
    if (!hold || dir === config.userFontDir) return read(dir, options);
    entered.resolve(); await release.promise;
    return [];
  });
  try {
    const stale = fontLibrary.discoverCaptionFonts({ staleWhileRevalidate: true });
    await entered.promise;
    assert.deepEqual(await stale, first);
    const blocking = fontLibrary.discoverCaptionFonts();
    hold = false;
    fontLibrary.invalidateCaptionFontCache({ system: true });
    const current = await fontLibrary.discoverCaptionFonts();
    release.resolve();
    assert.deepEqual(await blocking, current);
    assert.deepEqual(await fontLibrary.discoverCaptionFonts(), current);
  } finally { release.resolve(); hook.mock.restore(); }
});

test('font inspection accepts shaped Khmer faces and identifies family/weight', async () => {
  const regular = await fontLibrary.inspectCaptionFontBuffer(syntheticFont({ family: 'Studio Test Khmer', khmer: true }));
  assert.equal(regular.length, 1);
  assert.equal(regular[0].family, 'Studio Test Khmer');
  assert.equal(regular[0].bold, false);
  assert.equal(regular[0].italic, false);

  const bold = await fontLibrary.inspectCaptionFontBuffer(syntheticFont({ family: 'Studio Test Khmer', subfamily: 'Bold', weight: 700 }));
  assert.equal(bold.length, 1);
  assert.equal(bold[0].bold, true);

  const latinOnly = await fontLibrary.inspectCaptionFontBuffer(syntheticFont({ family: 'Latin Only', khmer: false }));
  assert.deepEqual(latinOnly, []);
});

test('a locked superseded font warns on replacement and a retry selects the requested bytes', async (t) => {
  const family = 'Locked Replacement Fixture Khmer';
  const first = syntheticFont({ family });
  const second = Buffer.concat([first, Buffer.from([1])]);
  const add = (buffer: Buffer) => fontLibrary.importCaptionFonts([{ originalName: 'replacement.ttf', buffer }]);
  await add(first);
  const selected = async () => (await fontLibrary.discoverCaptionFonts()).find((font) => font.name === family)!;
  const oldPath = (await selected()).regularPath;
  const unlink = fs.unlink;
  const lock = t.mock.method(fs, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
    if (file === oldPath) throw Object.assign(new Error('Fixture lock'), { code: 'EPERM' });
    return unlink(file);
  });
  const result = await add(second);
  assert.deepEqual(result.imported, []);
  assert.match(result.warnings.join(' '), /previous font.*import it again/i);
  lock.mock.restore();
  assert.deepEqual((await add(second)).imported, [family]);
  assert.deepEqual(await fs.readFile((await selected()).regularPath), second);
  await fontLibrary.removeImportedCaptionFont((await selected()).id!);
});

test('user font import is local, groups regular/bold, and removes only Studio copies', async () => {
  const family = 'Studio Import Fixture Khmer';
  const result = await fontLibrary.importCaptionFonts([
    { originalName: 'fixture-regular.ttf', buffer: syntheticFont({ family }) },
    { originalName: 'fixture-bold.otf', buffer: syntheticFont({ family, subfamily: 'Bold', weight: 700 }) },
  ]);
  assert.deepEqual(result.imported, [family]);
  assert.deepEqual(result.warnings, []);
  const imported = result.fonts.find((font) => font.name === family);
  assert.ok(imported);
  assert.equal(imported.source, 'studio-imported');
  assert.equal(imported.boldAvailable, true);
  assert.equal(imported.removable, true);
  assert.match(imported.id || '', /^studio:[0-9a-f]{16}$/);

  const files = await fs.readdir(config.userFontDir);
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => /-(regular|bold)-[0-9a-f]{20}\.(ttf|otf)$/.test(file)));

  // Windows font/AV indexing may briefly leave transaction-shaped siblings.
  // Removal must clean only Studio-managed debris and still satisfy the existing
  // contract that the imported family leaves no files behind.
  await fs.writeFile(path.join(config.userFontDir, `${files[0]}.tmp`), 'synthetic managed debris');
  await fs.writeFile(path.join(config.userFontDir, `${files[1]}.1234.abcd.tmp`), 'synthetic managed debris');

  const afterRemoval = await fontLibrary.removeImportedCaptionFont(imported.id!);
  assert.equal(afterRemoval.some((font) => font.name === family && font.source === 'studio-imported'), false);
  assert.deepEqual(await fs.readdir(config.userFontDir), []);
});

test('bold-only imports explain how to recover instead of creating an unusable family', async () => {
  const result = await fontLibrary.importCaptionFonts([
    { originalName: 'lonely-bold.ttf', buffer: syntheticFont({ family: 'Studio Bold Only Khmer', subfamily: 'Bold', weight: 700 }) },
  ]);
  assert.deepEqual(result.imported, []);
  assert.ok(result.warnings.some((warning) => /add the Regular face/i.test(warning)));
  assert.deepEqual(await fs.readdir(config.userFontDir), []);
});
