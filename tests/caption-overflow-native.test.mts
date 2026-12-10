import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { buildCaptionWordTiming, DEFAULT_CAPTION_APPEARANCE, type CaptionSegment, type TimedToken } from '@kcs/shared';
// Both inspected regular faces omit U+00A0 from their Unicode cmap.
const NOTO_FACES_WITH_UNMAPPED_NBSP = new Set([
  'b122766dedf4af57abc999c04c43eeaef48571c013ef1f388d9d7e6cffc6690a',
  '32a8e02db082dc5e34e776a608ea49106cebcd03f5c983297c79c7f6aae8edb3',
]);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caption-overflow-native-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'missing.env');
const { fontCapabilities, prepareCaptionFonts, buildAssDocument, buildAssCaptionFilter } = await import('../apps/server/src/services/caption-renderer.js');
const { validateCaptionOverflow, CaptionOverflowError, invalidateCaptionOverflowCache, buildCaptionOverflowProbe, captionCmapGlyph, captionOverflowSourceFilter, parseCaptionOverflowBounds } = await import('../apps/server/src/services/caption-overflow.js');
const { planCaptionOverflowBatches } = await import('../apps/server/src/services/caption-overflow-batches.js');
after(async () => { invalidateCaptionOverflowCache(); await fs.rm(root, { recursive: true, force: true }); });
const fonts = await fontCapabilities();
const geometryFamily = process.platform === 'win32' ? 'Leelawadee UI' : process.platform === 'linux' ? 'Noto Sans Khmer' : undefined;
const font = fonts.find((item) => item.available && item.boldAvailable && (!geometryFamily || item.name === geometryFamily));
assert.ok(font, 'A reviewed regular and bold Khmer font is required.');
const appearance = { ...DEFAULT_CAPTION_APPEARANCE, fontFamily: font.name, fontSize1080: 64, outlineWidth1080: 0, shadowWidth1080: 0, bold: false };
const fontDirectory = await prepareCaptionFonts(root, appearance);
const base = { width: 360, height: 640, fontDirectory, workDir: root, appearance };
const cue = (text: string) => ({ id: 'test', text, startMs: 100, endMs: 1800 });

test('pure word-fill RGB changes share one real probe state and preserve native fit and overflow', async () => {
  for (const [word, overflow] of [['Hi', false], ['WIDESTWINDOW', true]] as const) {
    const caption = cue(word + ' OK');
    const wordTiming = buildCaptionWordTiming(caption, [
      { id: 'a', text: word, startMs: 100, endMs: 460, spaceBefore: false, timingSource: 'stt' },
      { id: 'b', text: 'OK', startMs: 550, endMs: 1100, spaceBefore: true, timingSource: 'stt' },
    ]);
    assert.ok(wordTiming);
    const captions = [{ ...caption, wordTiming }];
    for (const highlightColor of ['#000000', '#FFFFFF', '#D7FF4F']) {
      const style = { ...appearance, textColor: '#804080', highlightMode: 'word' as const, fontSize1080: 120, highlightColor };
      const states = new Map<string, number[]>();
      const document = buildAssDocument(captions, style, base.width, base.height, undefined, undefined, states);
      const lines = document.split('\n').filter((line) => line.startsWith('Dialogue:'));
      assert.ok(new Set(lines.map((line) => line.split(',').slice(9).join(','))).size >= 3);
      const probe = buildCaptionOverflowProbe(document, base.width, base.height, 512, 512, states);
      assert.equal(probe.count, 1);
      assert.deepEqual(probe.captionGroups, [[[0]]]);
      assert.ok(probe.document.includes(lines[0].split(',').slice(9).join(',')), 'measure the actual first paint');
      const result = validateCaptionOverflow({ ...base, captions, appearance: style, collectIssues: true });
      if (overflow) await assert.rejects(result, (error) => error instanceof CaptionOverflowError && error.kind === 'overflow'
        && error.captionGroups[0]?.[0] === caption.id);
      else await result;
    }
  }
});

test('fit cache reuses individual padded states, measures only misses and preserves request budgets and diagnostic indices', async (t) => {
  const spawn = childProcess.spawn;
  const counts: number[] = [];
  const hook = t.mock.method(childProcess, 'spawn', (exe, args, options) => {
    counts.push(Number(args[args.indexOf('-frames:v') + 1]));
    return spawn(exe, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  const request = { ...base, cacheScope: 'state-fit', allowBatches: false, collectIssues: true };
  const captions = ['one', 'two', 'three', 'four'].map((text, i) => ({
    id: text, text, startMs: i * 1000, endMs: (i + 1) * 1000,
  }));
  await validateCaptionOverflow({ ...request, captions: captions.slice(0, 3) });
  await validateCaptionOverflow({ ...request, captions: captions.slice(1, 3) });
  assert.deepEqual(counts, [3]);
  await validateCaptionOverflow({ ...request, captions: captions.slice(2) });
  assert.deepEqual(counts, [3, 1]);
  const spaces = { ...cue('\u00a0'.repeat(2000)), startMs: 5000, endMs: 5100 };
  await assert.rejects(validateCaptionOverflow({ ...request, captions: [captions[0], spaces] }),
    (error) => error instanceof CaptionOverflowError && error.kind === 'unverifiable');
  assert.deepEqual(counts, [3, 1]);
  // A safe but larger pad changes the physical measurement even for identical paint.
  await validateCaptionOverflow({ ...request, captions: [captions[0], { ...spaces, text: '\u00a0'.repeat(60) }] });
  assert.deepEqual(counts, [3, 1, 1]);
  const fresh = { ...captions[1], text: 'new' };
  const large = { ...captions[2], text: 'W'.repeat(20) }; // Outside the video, inside the inspection guard.
  await assert.rejects(validateCaptionOverflow({ ...request, captions: [captions[0], fresh, large] }),
    (error) => error instanceof CaptionOverflowError && error.kind === 'overflow' && error.captionGroups[0]?.[0] === large.id);
  await validateCaptionOverflow({ ...request, captions: [fresh] });
  assert.deepEqual(counts.slice(-2), [2, 1], 'a failed run cannot seed even its fitting state');
  invalidateCaptionOverflowCache(request.cacheScope);
  await validateCaptionOverflow({ ...request, captions: captions.slice(0, 2) });
  assert.equal(counts.at(-1), 2);
});

test('a cached native document cannot bypass the guard for a nonpainting NBSP-only cue', async () => {
  const clean = [cue('hello')];
  const padded = [...clean, { ...cue('\u00a0'.repeat(2000)), startMs: 2000, endMs: 2200 }];
  assert.equal(buildAssDocument(clean, appearance, base.width, base.height), buildAssDocument(padded, appearance, base.width, base.height));
  await validateCaptionOverflow({ ...base, captions: clean, cacheScope: 'nbsp-budget' });
  await assert.rejects(validateCaptionOverflow({ ...base, captions: padded, cacheScope: 'nbsp-budget' }),
    (error) => error instanceof CaptionOverflowError && error.kind === 'unverifiable');
  const overBudget = Array.from({ length: 101 }, (_, i) => ({
    ...cue('\u00a0'.repeat(2000)), startMs: 2000 + 10 * i, endMs: 2010 + 10 * i,
  }));
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [...clean, ...overBudget], cacheScope: 'nbsp-budget', allowBatches: false }),
    (error) => error instanceof CaptionOverflowError && error.kind === 'unverifiable');
});

test('verified evidence avoids staged reads, resolves new whitespace metrics and rehashes on a stat mismatch', async (t) => {
  const { preparePreviewFonts } = await import('../apps/server/src/services/caption-renderer.js');
  const lease = await preparePreviewFonts(path.join(root, 'evidence'), appearance);
  try {
    assert.ok(lease.fontEvidence);
    const request = { ...base, fontDirectory: lease.directory, fontEvidence: lease.fontEvidence, cacheScope: 'font-evidence' };
    const target = path.join(lease.directory, lease.fontEvidence.files[0].name);
    const data = await fs.readFile(target);
    assert.equal(lease.fontEvidence.files[0].sha256, createHash('sha256').update(data).digest('hex'));
    assert.equal(lease.fontEvidence.signature, createHash('sha256').update(lease.fontEvidence.files[0].name).update('\0').update(data).update('\0').digest('hex'));
    await validateCaptionOverflow({ ...request, captions: [cue('hello')] });
    let reads = 0;
    const read = fs.readFile.bind(fs);
    t.mock.method(fs, 'readFile', (file, options) => {
      if (file === target) reads++;
      return read(file, options);
    });
    await validateCaptionOverflow({ ...request, captions: [cue('hello\u00a0world')] });
    assert.equal(reads, 0);
    await fs.utimes(target, new Date(0), new Date(0));
    await validateCaptionOverflow({ ...request, captions: [cue('hello\u00a0world')] });
    assert.equal(reads, 1);
    await fs.writeFile(target, Buffer.alloc(data.length));
    await assert.rejects(validateCaptionOverflow({ ...request, captions: [cue('hello')] }), CaptionOverflowError);
    assert.equal(reads, 2);
  } finally { lease.release(); }
});

test('verified layouts refresh on hit and evict only the oldest of 4096 project-scoped entries', async () => {
  const { VerifiedCaptionLayouts } = await import('../apps/server/src/services/verified-caption-layouts.js');
  const cache = new VerifiedCaptionLayouts();
  for (let i = 0; i < 4096; i++) cache.remember(String(i), 'a');
  assert.ok(cache.has('0', 'a'));
  cache.remember('another', 'b');
  assert.equal(cache.has('1', 'a'), false);
  assert.equal(cache.has('0', 'b'), false);
  assert.ok(cache.has('0', 'a'));
  cache.invalidate('a');
  assert.equal(cache.has('0', 'a'), false);
  assert.ok(cache.has('another', 'b'));
});

test('native fit preserves words and permits legitimate internal-margin overhang', async () => {
  await validateCaptionOverflow({ ...base, captions: [cue('hello world')], appearance: { ...appearance, maxWidthPct: 30 } });
  await validateCaptionOverflow({ ...base, captions: [cue('ខ្ញុំចូលចិត្តប្រទេសកម្ពុជាខ្លាំងណាស់')] });
});
test('native horizontal overflow rejects instead of shrinking or splitting', async () => {
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('WIDESTWINDOW')], appearance: { ...appearance, fontSize1080: 120 } }), CaptionOverflowError);
});
test('native vertical overflow and painted decorations reject', async () => {
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue(Array(20).fill('hello').join('\n'))] }), CaptionOverflowError);
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('WIDESTWINDOW')], appearance: { ...appearance, fontSize1080: 112, maxWidthPct: 100, backgroundEnabled: true, backgroundOpacity: 0.5, backgroundPadding1080: 28 } }), CaptionOverflowError);
});
test('black paint, faded motion and odd frame dimensions are measured', async () => {
  for (const motionPreset of ['fade', 'soft-pop', 'rise'] as const) {
    await validateCaptionOverflow({ ...base, width: 361, height: 641, captions: [cue('hello')], appearance: { ...appearance, textColor: '#000000', motionPreset } });
  }
});
test('cancellation, unsafe allocation and missing fonts never produce a cached fit', async () => {
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('hello')], shouldCancel: () => true }), /cancelled/);
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('  ')], shouldCancel: () => true }), /cancelled/);
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('  ')], shouldCancel: () => true }, 1), /cancelled/);
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('hello')], width: 8192, height: 8192 }), CaptionOverflowError);
  const empty = path.join(root, 'empty'); await fs.mkdir(empty);
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('hello')], fontDirectory: empty }), CaptionOverflowError);
  await validateCaptionOverflow({ ...base, captions: [cue('hello')], cacheScope: 'project-a' });
  invalidateCaptionOverflowCache('project-a');
  await validateCaptionOverflow({ ...base, captions: [cue('hello')], cacheScope: 'project-a' });
});

test('asymmetric two-axis guard leaves the original native crop pixel-identical', async () => {
  const { config } = await import('../apps/server/src/config.js');
  for (const alignment of ['left', 'center', 'right'] as const) {
    const a = { ...appearance, alignment, motionPreset: 'soft-pop' as const, backgroundEnabled: true, glowEnabled: true, glowWidth1080: 12, glowOpacity: 0.7 };
    const original = buildAssDocument([cue('ខ្មែរកម្ពុជា CapCut')], a, 361, 641, undefined, 180);
    const padded = buildCaptionOverflowProbe(original, 361, 641, 512, 768);
    assert.equal(padded.count, 1);
    const render = async (document: string, padded: boolean) => {
      const file = path.join(root, `parity-${alignment}-${padded}.ass`);
      await fs.writeFile(file, document);
      return execFileSync(config.ffmpegPath, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${padded ? 1385 : 361}x${padded ? 2177 : 641}:r=1,format=rgba`, '-vf', buildAssCaptionFilter(file, fontDirectory) + (padded ? ',crop=361:641:512:768' : ''), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 4_000_000 });
    };
    assert.deepEqual(await render(padded.document, true), await render(original, false), alignment);
  }
});

test('disconnected ink beyond the guard cannot yield a false fit', async () => {
  for (const blank of ['\u00a0', '\n']) {
    await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue(`hello${blank.repeat(200)}hello${blank.repeat(200)}hello`)] }), CaptionOverflowError);
  }
});

test('two ink islands separated by nonbreaking spaces cannot fit', async () => {
  // Disconnected ink must not yield a false fit.
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue(`hello${'\u00a0'.repeat(200)}hello`)] }), CaptionOverflowError);
});

test('ordinary nonbreaking phrases and a blank line remain supported', async () => {
  for (const text of ['hello\u00a0world', 'hello\n\nworld']) {
    await validateCaptionOverflow({ ...base, captions: [cue(text)] });
  }
});
test('opacity frontier retains only real dominating paint states', () => {
  const original = buildAssDocument([cue('hello')], { ...appearance, motionPreset: 'fade' }, 360, 640);
  const probe = buildCaptionOverflowProbe(original, 360, 640, 512);
  assert.equal(probe.count, 1, 'a full-size fade needs only its most opaque actual state');
  const overlapping = [cue('hello'), { ...cue('world'), id: 'second', startMs: 1700, endMs: 3300 }];
  const overlap = buildCaptionOverflowProbe(buildAssDocument(overlapping, { ...appearance, motionPreset: 'fade' }, 360, 640), 360, 640, 512);
  assert.ok(overlap.count > 3, 'independent fading cues retain incomparable actual paint states');
});


test('invisible format characters cannot hide distant ink beyond the guard', async () => {
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('A' + ('\n\u200B').repeat(80) + 'Z')] }), CaptionOverflowError);
  await validateCaptionOverflow({ ...base, captions: [cue('hello\u200B world')] });
});

test('ordinary 4K portrait captions fit with axis-specific native guards', async (t) => {
  await validateCaptionOverflow({ ...base, width: 2160, height: 3840, captions: [cue('hello world')] });
  for (const [name, fontSize1080, text] of [
    ['Noto Sans Khmer', 120, 'hello'],
    ['Noto Sans Khmer', 120, 'hello world'],
    ['Noto Sans Khmer', 120, 'hello\u00a0world'],
    ['Noto Serif Khmer', 64, 'hello world'],
    ['Noto Serif Khmer', 88, 'hello world'],
  ] as const) {
    await t.test(`${name} Size ${fontSize1080}: ${text}`, {
      skip: fonts.some((item) => item.name === name && item.available) ? false : `${name} is not installed; generic available-face 4K coverage still runs`,
    }, async () => {
      const a = { ...appearance, fontFamily: name, fontSize1080 };
      const directory = await fs.mkdtemp(path.join(root, 'portrait-fonts-'));
      const staged = await prepareCaptionFonts(directory, a);
      const input = { ...base, width: 2160, height: 3840, fontDirectory: staged, appearance: a, captions: [cue(text)] };
      if (name === 'Noto Sans Khmer' && fontSize1080 === 120 && text === 'hello\u00a0world') {
        const regularFaces = (await fs.readdir(staged, { withFileTypes: true }))
          .filter((file) => file.isFile() && path.parse(file.name).name === 'regular');
        const [regular] = regularFaces;
        assert.ok(regular && regularFaces.length === 1, `Expected exactly one staged regular face for ${name}`);
        const sha256 = createHash('sha256').update(await fs.readFile(path.join(staged, regular.name))).digest('hex');
        if (NOTO_FACES_WITH_UNMAPPED_NBSP.has(sha256)) {
          // The missing NBSP mapping makes the conservative allocation exceed the pixel cap.
          // Ink fits in a separate padded render; see docs/RELIABILITY-FOLLOWUP-20261118.md (item 2).
          await assert.rejects(validateCaptionOverflow(input), (error) => error instanceof CaptionOverflowError && error.kind === 'unverifiable');
          return;
        }
      }
      await validateCaptionOverflow(input);
    });
  }
});

test('bounded Unicode cmap lookup supports formats 4 and 12', () => {
  const format4 = Buffer.alloc(24);
  format4.writeUInt16BE(4, 0); format4.writeUInt16BE(24, 2); format4.writeUInt16BE(2, 6);
  format4.writeUInt16BE(32, 14); format4.writeUInt16BE(32, 18); format4.writeInt16BE(-29, 20);
  assert.equal(captionCmapGlyph(format4, 32), 3);
  const ranged = Buffer.alloc(26); format4.copy(ranged);
  ranged.writeUInt16BE(26, 2); ranged.writeInt16BE(2, 20); ranged.writeUInt16BE(2, 22); ranged.writeUInt16BE(5, 24);
  assert.equal(captionCmapGlyph(ranged, 32), 7);
  const format12 = Buffer.alloc(28);
  format12.writeUInt16BE(12, 0); format12.writeUInt32BE(28, 4); format12.writeUInt32BE(1, 12);
  format12.writeUInt32BE(32, 16); format12.writeUInt32BE(34, 20); format12.writeUInt32BE(3, 24);
  assert.equal(captionCmapGlyph(format12, 32), 3);
  assert.equal(captionCmapGlyph(format12, 33), 4);
  assert.equal(captionCmapGlyph(format12, 35), 0);
  assert.throws(() => captionCmapGlyph(format12.subarray(0, 20), 32), CaptionOverflowError);
});


test('bounds source is finite before ASS and metadata evaluation', () => {
  assert.equal(captionOverflowSourceFilter(3), 'trim=end_frame=3,settb=1/1,setpts=PTS-STARTPTS');
  for (const count of [0, -1, 1.5, 8193, NaN]) assert.throws(() => captionOverflowSourceFilter(count), CaptionOverflowError);
});
test('bounds metadata requires every exact sample and complete unique coordinates', () => {
  const frame = (n: number, time = n) => `frame:${n}    pts: ${time}    pts_time:${time}\npreflight=1\nlavfi.bbox.x1=600\nlavfi.bbox.x2=650\nlavfi.bbox.y1=700\nlavfi.bbox.y2=760\n`;
  const expected = [[600, 650, 700, 760], [600, 650, 700, 760]];
  assert.deepEqual(parseCaptionOverflowBounds(frame(0) + frame(1), 2), expected);
  assert.deepEqual(parseCaptionOverflowBounds((frame(0) + frame(1)).replaceAll('\n', '\r\n'), 2), expected);
  for (const output of [
    frame(0) + frame(1).replace('x1=600', 'x1=' + '9'.repeat(400)), // non-finite coordinate
    frame(0) + frame(1).replace('x1=600', 'x1=9007199254740992'), // unsafe integer
    frame(0) + frame(1).replace('x1=600', 'x1=999'), // reversed horizontal bounds
    frame(0) + frame(1).replace('y1=700', 'y1=999'), // reversed vertical bounds
    frame(0), // dropped expected sample
    frame(0) + frame(0), // duplicated identity
    frame(1) + frame(0), // reordered samples
    frame(0) + frame(1, 2), // wrong PTS
    frame(0) + frame(1).replace('lavfi.bbox.x1=600\n', ''), // blank/incomplete sample
    frame(0) + frame(1) + 'frame:2 pts:2 pts_time:2\npreflight=1\n', // Windows-style trailing blank look-ahead
    frame(0) + frame(1) + frame(2), // extra painted sample is not ignored either
    frame(0) + frame(1) + 'lavfi.bbox.x1=600\n', // ambiguous repeated coordinate
  ]) assert.throws(() => parseCaptionOverflowBounds(output, 2), CaptionOverflowError);
});
test('finite native source measures every distinct state in a batch', async () => {
  const captions = [cue('hello'), { ...cue('world'), id: 'second', startMs: 2000, endMs: 3000 }];
  await validateCaptionOverflow({ ...base, captions });
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [...captions, {
    ...cue('WIDESTWINDOW'), id: 'overflow-last', startMs: 4000, endMs: 5000,
  }], appearance: { ...appearance, fontSize1080: 120 } }), CaptionOverflowError);
});

test('upstream finite source reaches EOF before an oversized output request', async () => {
  const { config } = await import('../apps/server/src/config.js');
  const output = execFileSync(config.ffmpegPath, ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=white:s=16x16:r=1',
    '-vf', `${captionOverflowSourceFilter(3)},bbox=min_val=0,metadata=mode=print:file=-`,
    '-frames:v', '4', '-f', 'null', '-'], { windowsHide: true, timeout: 10000 }).toString();
  assert.deepEqual(parseCaptionOverflowBounds(output, 3), Array(3).fill([0, 15, 0, 15]));
});

test('layout diagnostics attribute duplicate native paint to each actual caption', async () => {
  const captions = [
    { ...cue('hello'), id: 'fits' },
    { ...cue('WIDESTWINDOW'), id: 'late-one', startMs: 2000, endMs: 3000 },
    { ...cue('WIDESTWINDOW'), id: 'late-two', startMs: 4000, endMs: 5000 },
  ];
  const a = { ...appearance, fontSize1080: 120 };
  const states = new Map<string, number[]>();
  const diagnosticDocument = buildAssDocument(captions, a, base.width, base.height, undefined, undefined, states);
  assert.equal(diagnosticDocument, buildAssDocument(captions, a, base.width, base.height), 'attribution must not change rendered bytes');
  const probe = buildCaptionOverflowProbe(diagnosticDocument, base.width, base.height, 512, 512, states);
  assert.ok(probe.captionGroups.some((groups) => JSON.stringify(groups) === '[[1],[2]]'), 'native deduplication must retain both occurrences');
  await assert.rejects(validateCaptionOverflow({ ...base, captions, appearance: a, collectIssues: true }), (error: unknown) => {
    assert.ok(error instanceof CaptionOverflowError);
    assert.equal(error.kind, 'overflow');
    assert.deepEqual(error.captionGroups, [['late-one'], ['late-two']]);
    return true;
  });
});

test('layout diagnostics report the actual overlap group without blaming a single caption', async () => {
  const text = Array(8).fill('hello').join('\n');
  const first = { ...cue(text), id: 'overlap-a' };
  const second = { ...cue(text), id: 'overlap-b', startMs: 2000, endMs: 3000 };
  await validateCaptionOverflow({ ...base, captions: [first, second], collectIssues: true });
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [first, { ...second, startMs: 500 }], collectIssues: true }), (error: unknown) => {
    assert.ok(error instanceof CaptionOverflowError);
    assert.deepEqual(error.captionGroups, [['overlap-a', 'overlap-b']]);
    return true;
  });
});

test('diagnostic opacity dominance retains different source groups and rejects unknown bounds', async () => {
  const states = new Map<string, number[]>();
  const document = buildAssDocument([
    { ...cue('hello'), id: 'first' }, { ...cue('hello'), id: 'short', startMs: 2000, endMs: 2080 },
  ], { ...appearance, motionPreset: 'fade' }, base.width, base.height, undefined, undefined, states);
  const probe = buildCaptionOverflowProbe(document, base.width, base.height, 512, 512, states);
  assert.ok(probe.captionGroups.some((groups) => groups.some((indices) => indices.join() === '0')));
  assert.ok(probe.captionGroups.some((groups) => groups.some((indices) => indices.join() === '1')));
  await assert.rejects(validateCaptionOverflow({ ...base, captions: [cue('hello')], width: 8192, height: 8192, collectIssues: true }), (error: unknown) => {
    assert.ok(error instanceof CaptionOverflowError);
    assert.equal(error.kind, 'unverifiable');
    assert.deepEqual(error.captionGroups, []);
    return true;
  });
});

test('whole-overlap native batches preserve original IDs and identify a late overflow', async () => {
  const captions = [
    { ...cue('a'), id: 'fits-first', startMs: 100, endMs: 700 },
    { ...cue('b'), id: 'fits-second', startMs: 800, endMs: 1400 },
    { ...cue('WIDESTWINDOW'), id: 'late-overflow', startMs: 1500, endMs: 2200 },
  ];
  const batches = planCaptionOverflowBatches(captions, 12);
  assert.deepEqual(batches.map((batch) => batch.captions.map((caption) => caption.id)),
    [['fits-first', 'fits-second'], ['late-overflow']]);
  const large = { ...appearance, fontSize1080: 120 };
  await assert.rejects(validateCaptionOverflow({ ...base, captions, appearance: large, collectIssues: true }, 12), (error: unknown) => {
    assert.ok(error instanceof CaptionOverflowError);
    assert.equal(error.kind, 'overflow');
    assert.deepEqual(error.captionGroups, [['late-overflow']]);
    return true;
  });
  // Existing 120-second finite budget and interruption ownership apply to every
  // native child. Aborting a multi-batch request cannot publish a clean result.
  const stopped = AbortSignal.abort(new Error('batch was cancelled'));
  await assert.rejects(validateCaptionOverflow({ ...base, captions, appearance: large, signal: stopped }, 12), /batch was cancelled/);
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.startsWith('caption-bounds-')), []);
});

test('whole-overlap partition preserves exact native word, glow, background and motion geometry', async () => {
  const spoken: CaptionSegment = { id: 'spoken', text: 'ខ្មែរកម្ពុជា', startMs: 100, endMs: 900 };
  const words: TimedToken[] = [
    { id: 'khmer', text: 'ខ្មែរ', startMs: 180, endMs: 340, spaceBefore: false, timingSource: 'stt' },
    { id: 'cambodia', text: 'កម្ពុជា', startMs: 500, endMs: 700, spaceBefore: false, timingSource: 'stt' },
  ];
  const timing = buildCaptionWordTiming(spoken, words);
  assert.ok(timing);
  const captions = [
    { ...cue('OK'), id: 'overlay-first', startMs: 400, endMs: 780 },
    { ...spoken, wordTiming: timing },
    { ...cue('Later'), id: 'later', startMs: 1100, endMs: 1850 },
  ];
  const firstComponentChars = captions[0].text.length + captions[1].text.length;
  const batches = planCaptionOverflowBatches(captions, firstComponentChars);
  assert.deepEqual(batches.map((batch) => batch.captions.map((caption) => caption.id)),
    [['overlay-first', 'spoken'], ['later']]);

  const decorated = { ...appearance, fontSize1080: 36, maxWidthPct: 90, positionBottomPct: 15,
    highlightMode: 'word' as const, glowEnabled: true, glowWidth1080: 4, glowOpacity: .35,
    backgroundEnabled: true, backgroundPadding1080: 4, backgroundOpacity: .45,
    motionDurationMs: 160 };
  const events = (document: string) => document.split('\n').filter((line) => line.startsWith('Dialogue: '));
  for (const motionPreset of ['fade', 'rise', 'soft-pop'] as const) {
    const style = { ...decorated, motionPreset };
    const full = buildAssDocument(captions, style, 360, 640);
    const split = batches.flatMap((batch) => events(buildAssDocument(batch.captions, style, 360, 640)));
    assert.deepEqual(split, events(full), `${motionPreset}: layer, active group, original clock, word paint and geometry stay byte-identical`);
  }

  const style = { ...decorated, motionPreset: 'soft-pop' as const };
  await validateCaptionOverflow({ ...base, captions, appearance: style }, firstComponentChars);
  const { config } = await import('../apps/server/src/config.js');
  const render = async (document: string, atMs: number, label: string) => {
    const file = path.join(root, `partition-${label}-${atMs}.ass`);
    await fs.writeFile(file, document, 'utf8');
    return execFileSync(config.ffmpegPath, [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=360x640:r=1,format=rgba',
      '-vf', `settb=1/1000,setpts=${atMs},${buildAssCaptionFilter(file, fontDirectory)}`,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
    ], { windowsHide: true, maxBuffer: 2_000_000, timeout: 30_000 });
  };
  for (const [index, atMs] of [600, 1300].entries()) {
    const full = await render(buildAssDocument(captions, style, 360, 640), atMs, 'full');
    const partial = await render(buildAssDocument(batches[index].captions, style, 360, 640), atMs, 'batch');
    assert.deepEqual(partial, full, `at ${atMs}ms the saved full renderer and the native measured subset have identical pixels`);
  }
});

test('Rise two-pass overflow validation and staged fonts stay verifiable past Windows MAX_PATH', async () => {
  const { findRiseOverflowFixture } = await import('./helpers/rise-overflow-fixture.mjs');
  const riseBase = {
    ...appearance, fontSize1080: 88, outlineWidth1080: 0, shadowWidth1080: 0,
    bold: false, highlightMode: 'off' as const, motionPreset: 'rise' as const, motionDurationMs: 160,
  };
  const capabilities = {
    supported: true, fonts, subtitlesFilter: true, encoders: [], resolutions: [], availableDiskBytes: 0, warnings: [],
    source: { width: 360, height: 640, displayWidth: 360, displayHeight: 640, rotation: 0, durationMs: 4000,
      frameRate: 30, variableFrameRate: false, videoCodec: 'h264', pixelFormat: 'yuv420p', bitDepth: 8, hdr: 'sdr' as const,
      audioCodecs: [], audioStreams: 0 },
  };
  const fixture = await findRiseOverflowFixture(
    riseBase,
    { id: 'overflow', text: 'g', startMs: 400, endMs: 3500 },
    capabilities,
  );
  // Exceed both libuv's mkdtemp limit and libass's path limit, even with a short temp root.
  const deepRoot = path.join(root, 'nested-a'.repeat(10));
  const deepParent = path.join(deepRoot, 'nested-b'.repeat(10), 'nested-c'.repeat(10), "o'brien [deep]");
  const deepWorkDir = path.join(deepParent, 'work');
  const deepFontsDir = path.join(deepParent, 'fonts');
  assert.ok(path.join(deepWorkDir, 'caption-bounds-123456', 'bounds.ass').length > 265);
  assert.ok(deepFontsDir.length > 260);
  try {
    await fs.mkdir(deepWorkDir, { recursive: true });
    await fs.mkdir(deepFontsDir, { recursive: true });
    for (const name of await fs.readdir(fontDirectory)) {
      await fs.copyFile(path.join(fontDirectory, name), path.join(deepFontsDir, name));
    }
    // 1. Fitting Rise caption must pass, not fail closed as unverifiable.
    await validateCaptionOverflow({
      captions: [cue('សួស្តី')],
      appearance: { ...riseBase, fontSize1080: 44, positionBottomPct: 12 },
      width: 360,
      height: 640,
      fontDirectory: deepFontsDir,
      workDir: deepWorkDir,
      allowBatches: false,
    });
    // 2. Two-pass Rise overflow must report kind === 'overflow', never 'unverifiable'.
    await assert.rejects(
      validateCaptionOverflow({
        captions: fixture.captions,
        appearance: { ...fixture.appearance, motionPreset: 'rise' },
        width: 360,
        height: 640,
        fontDirectory: deepFontsDir,
        workDir: deepWorkDir,
        allowBatches: false,
      }),
      (error: unknown) => {
        assert.ok(error instanceof CaptionOverflowError);
        assert.equal(error.kind, 'overflow');
        return true;
      },
    );
    assert.deepEqual((await fs.readdir(deepWorkDir)).filter((name) => name.startsWith('caption-bounds-')), []);
  } finally {
    await fs.rm(deepRoot, { recursive: true, force: true });
  }
});
