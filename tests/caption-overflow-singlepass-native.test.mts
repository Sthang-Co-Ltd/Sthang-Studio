import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  buildCaptionWordTiming, DEFAULT_CAPTION_APPEARANCE, type CaptionAppearance, type CaptionSegment,
} from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caption-overflow-singlepass-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'missing.env');
after(() => fs.rm(root, { recursive: true, force: true }));

const { config } = await import('../apps/server/src/config.js');
const { buildAssCaptionFilter, buildAssDocument, fontCapabilities, prepareCaptionFonts } =
  await import('../apps/server/src/services/caption-renderer.js');
const {
  buildCaptionOverflowProbe, CaptionOverflowError, captionOverflowSourceFilter, parseCaptionOverflowBounds,
  toSinglePassOverflowDocument, validateCaptionOverflow,
} = await import('../apps/server/src/services/caption-overflow.js');

const style = 'Style: Default,Font,40,&H0a000000,&H1bAABBCC,&H2c000000,&H3d123480,0,0,0,0,100,100,0,0,1,0,0,2,8,8,8,1';
const dialogue = (text: string) => 'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,' + text;

test('single-pass colors share a case-insensitive injective map across styles and every inline channel', () => {
  const overrides = '{\\c&Haabbcc&\\1c&H000000&\\2c&H123480&\\3c&H0000FF&\\4c&H0000FF&}';
  const unaffected = '{\\c}{\\c\\1a&HFA&\\rDefault\\fad(1,2)\\move(1,2,3,4)}\\{}c&H112233&, កម្ពុជា';
  const header = '\uFEFF[Script Info]\r\n; keep  spaces\r\n';
  const original = header + style + '\n' + dialogue(overrides + unaffected) + '\r\n\n';
  const mappedStyle = style.replace(
    '&H0a000000,&H1bAABBCC,&H2c000000,&H3d123480',
    '&H0A0000FF,&H1B0001CC,&H2C0000FF,&H3D000280',
  );
  const mappedOverrides = '{\\c&H0001CC&\\1c&H0000FF&\\2c&H000280&\\3c&H0003FF&\\4c&H0003FF&}';
  assert.equal(toSinglePassOverflowDocument(original), header + mappedStyle + '\n'
    + dialogue(mappedOverrides + unaffected) + '\r\n\n');
  const laterStyle = style.replaceAll('000000', '0000FF');
  assert.equal(toSinglePassOverflowDocument(original + laterStyle)?.split('\n').at(-1),
    mappedStyle.replaceAll('0000FF', '0003FF'));
});

test('single-pass red takes the brighter polarity and keeps all six colors distinct', () => {
  const reds = ['00', '01', '7F', '80', 'FE', 'FF'];
  const original = dialogue(reds.map((red) => '{\\1c&H1234' + red + '&}X').join(''));
  assert.equal(toSinglePassOverflowDocument(original), dialogue(
    ['FF', 'FE', '80', '80', 'FE', 'FF'].map((red, i) => '{\\1c&H000' + i + red + '&}X').join(''),
  ));
});

test('single-pass opts out of unsupported ASS tags, style fields and palette sizes', () => {
  for (const tag of ['\\t(0,100,\\fs10)', '\\t (0,100,\\fs10)', '\\1c&HFF&', '\\1c&H12345678&',
    '\\1C&H112233&', '\\1c&h112233&']) {
    assert.equal(toSinglePassOverflowDocument(dialogue('{' + tag + '}X')), undefined, tag);
  }
  for (const unsupported of [style.slice(0, -2), style + ',0', style.replace('&H0a000000', '&H000000')]) {
    assert.equal(toSinglePassOverflowDocument(unsupported), undefined);
  }
  const palette = Array.from({ length: 65_537 }, (_, i) => dialogue(
    '{\\c&H' + i.toString(16).padStart(6, '0') + '&}X',
  ));
  assert.ok(toSinglePassOverflowDocument(palette.slice(0, -1).join('\n'))?.endsWith('{\\c&HFFFFFF&}X'));
  assert.equal(toSinglePassOverflowDocument(palette.join('\n')), undefined);
});

const fonts = await fontCapabilities();
const family = process.platform === 'win32' ? 'Leelawadee UI' : 'Noto Sans Khmer';
assert.ok(fonts.some((font) => font.available && font.name === family), 'The native fixture requires ' + family);
const appearance: CaptionAppearance = {
  ...DEFAULT_CAPTION_APPEARANCE, fontFamily: family, bold: false, maxWidthPct: 96,
  outlineWidth1080: 0, shadowWidth1080: 0,
};
const fontDirectory = await prepareCaptionFonts(root, appearance);

function cue(text: string): CaptionSegment {
  return { id: 'cue', text, startMs: 100, endMs: 500 };
}

function highlight(first: string, second: string, spaceBefore = false) {
  const caption = cue(first + (spaceBefore ? ' ' : '') + second);
  const wordTiming = buildCaptionWordTiming(caption, [
    { id: 'first', text: first, startMs: 180, endMs: 270, spaceBefore: false, timingSource: 'stt' },
    { id: 'second', text: second, startMs: 330, endMs: 420, spaceBefore, timingSource: 'stt' },
  ]);
  assert.ok(wordTiming);
  return { ...caption, wordTiming };
}

interface NativeFrame {
  styles: string[];
  events: string[];
}

// Preserve every compiled interval and layer. Do not use the production paint
// frontier or Rise families as the oracle for either optimization.
function rawIntervals(document: string): NativeFrame[] {
  const lines = document.split('\n');
  const styles = lines.filter((line) => line.startsWith('Style: '));
  const intervals = new Map<string, string[]>();
  for (const line of lines) {
    if (!line.startsWith('Dialogue: ')) continue;
    const [, start, end] = line.split(',', 3);
    const key = start + ',' + end;
    const events = intervals.get(key) ?? [];
    events.push(line);
    intervals.set(key, events);
  }
  return Array.from(intervals.values(), (events) => ({ styles, events }));
}

function nativeDocument(width: number, height: number, pad: number, frames: NativeFrame[]) {
  const lines = buildAssDocument([], appearance, width + 2 * pad, height + 2 * pad).split('\n');
  const header = lines.filter((line) => !line.startsWith('Style: ') && !line.startsWith('[Events]')
    && !line.startsWith('Format: Layer,')).join('\n');
  const styles: string[] = [];
  const events: string[] = [];
  const stylesByRecipe = new Map<string, string>();
  for (const [index, frame] of frames.entries()) {
    const names = new Map<string, string>();
    for (const styleLine of frame.styles) {
      const parts = styleLine.slice(7).split(',');
      const key = parts.slice(1).join(',');
      let name = stylesByRecipe.get(key);
      if (name === undefined) {
        name = 'Probe' + styles.length;
        stylesByRecipe.set(key, name);
        for (const margin of [19, 20, 21]) parts[margin] = String(Number(parts[margin]) + pad);
        styles.push('Style: ' + [name, ...parts.slice(1)].join(','));
      }
      names.set(parts[0], name);
    }
    for (const event of frame.events) {
      const parts = event.split(',');
      parts[1] = '0:' + String(Math.floor(index / 60)).padStart(2, '0') + ':' + String(index % 60).padStart(2, '0') + '.00';
      const end = index + 1;
      parts[2] = '0:' + String(Math.floor(end / 60)).padStart(2, '0') + ':' + String(end % 60).padStart(2, '0') + '.00';
      assert.ok(names.has(parts[3]));
      parts[3] = names.get(parts[3])!;
      for (const margin of [5, 6, 7]) if (Number(parts[margin])) parts[margin] = String(Number(parts[margin]) + pad);
      events.push(parts.join(',').replace(/\\pos\(([-\d.]+),([-\d.]+)\)/g,
        (_, x: string, y: string) => '\\pos(' + (Number(x) + pad) + ',' + (Number(y) + pad) + ')'));
    }
  }
  return [header, ...styles, '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events, ''].join('\n');
}

async function nativeBounds(document: string, width: number, height: number, count: number, mode: 'single' | 'dual') {
  const file = path.join(root, mode + '-' + width + 'x' + height + '.ass');
  await fs.writeFile(file, document);
  const ass = buildAssCaptionFilter(file, fontDirectory);
  const source = '[0:v]' + captionOverflowSourceFilter(count);
  const matte = mode === 'single'
    ? source + ',' + ass + ',extractplanes=r'
    : source + ',split[black][whitebase];[black]' + ass + '[ink];[whitebase]lutrgb=r=255:g=255:b=255,'
      + ass + '[white];[white][ink]blend=all_mode=subtract,format=gbrp,extractplanes=r,lut=y=255-val';
  const render = spawnSync(config.ffmpegPath, [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=' + width + 'x' + height + ':r=1,format=rgba',
    '-filter_complex', matte + ',metadata=mode=add:key=preflight:value=1,bbox=min_val=0,metadata=mode=print:file=-[bounds]',
    '-map', '[bounds]', '-frames:v', String(count), '-f', 'null', '-',
  ], { encoding: 'utf8', maxBuffer: 4_000_000, windowsHide: true });
  assert.equal(render.status, 0, 'Expected a successful native ' + mode + ' matte at ' + width + '×' + height);
  return parseCaptionOverflowBounds(render.stdout, count);
}

test('a valid transform unsupported by the remapper runs the native dual-pass fallback', async (t) => {
  const width = 360;
  const height = 240;
  const captions = [cue('Hi')];
  const compiledDocument = buildAssDocument(captions, appearance, width, height)
    .replace(/^(Dialogue: (?:[^,]*,){9})/m, '$1{\\t(0,100,\\fs24)}');
  assert.equal(toSinglePassOverflowDocument(buildCaptionOverflowProbe(compiledDocument, width, height, 512).document), undefined);
  const originalSpawn = childProcess.spawn;
  const graphs: string[] = [];
  const spawn = t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: childProcess.SpawnOptions) => {
    const graphIndex = args.indexOf('-filter_complex');
    if (graphIndex !== -1) graphs.push(args[graphIndex + 1]);
    return originalSpawn(file, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const input = { captions, appearance, width, height, fontDirectory, workDir: root };
  await validateCaptionOverflow({ ...input, compiledDocument });
  await validateCaptionOverflow(input);
  assert.equal(graphs.length, 2);
  assert.match(graphs[0], /blend=all_mode=subtract/);
  assert.match(graphs[1], /,extractplanes=r,metadata=/);
  assert.doesNotMatch(graphs[1], /blend=|format=gbrp/);
});

test('un-grouped W|ATER paint overflows after a color change splits the kerned run', {
  skip: family !== 'Leelawadee UI' && 'Requires Leelawadee UI kerning metrics',
}, async () => {
  const captions = [highlight('W', 'ATER')];
  const width = 61;
  const height = 241;
  const pad = 64;
  const paint: CaptionAppearance = { ...appearance, textColor: '#FFFFFF', highlightColor: '#D7FF4F',
    highlightMode: 'word', fontSize1080: 114.25 };
  const document = buildAssDocument(captions, paint, width, height);
  const raw = rawIntervals(document);
  assert.ok(raw.length >= 3);
  const boxes = await nativeBounds(nativeDocument(width, height, pad, raw), width + 2 * pad, height + 2 * pad, raw.length, 'dual');
  const fits = ([l, r, top, b]: number[]) => l >= pad && r < pad + width && top >= pad && b < pad + height;
  const firstHighlight = raw.findIndex(({ events }) => events.some((event) => event.includes('{\\1c&H4FFFD7&}W')));
  assert.ok(firstHighlight > 0);
  assert.ok(fits(boxes[0]), 'The unhighlighted kerned run must fit');
  assert.equal(fits(boxes[firstHighlight]), false, 'The highlighted W must widen the raw run beyond the frame');
  assert.equal(boxes[firstHighlight][1], pad + width, 'The first overflowing pixel is just beyond the right edge');
  await assert.rejects(validateCaptionOverflow({ captions, appearance: paint, width, height, fontDirectory, workDir: root }),
    (error) => error instanceof CaptionOverflowError && error.kind === 'overflow');

  // Give the two states different vertical margins. The opacity frontier already
  // keeps them apart, so this exercises the separate Rise-family geometry key.
  const lines = document.split('\n');
  const inactive = raw[0].events[0];
  const highlighted = raw[firstHighlight].events[0].split(',');
  highlighted[7] = '32';
  const verticallyShifted = [...lines.filter((line) => !line.startsWith('Dialogue: ')), inactive, highlighted.join(',')].join('\n');
  assert.equal(buildCaptionOverflowProbe(verticallyShifted, width, height, pad).nativeCount, 2);
});

test('single-pass native bounds exactly match dual-pass across 206 seeded paint configurations', async () => {
  let seed = 0xa6a0f10;
  const pick = (limit: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  const paints: Array<Partial<CaptionAppearance>> = [
    { motionPreset: 'fade' },
    { motionPreset: 'rise' },
    { motionPreset: 'soft-pop' },
    { glowEnabled: true, glowWidth1080: 9, glowOpacity: 0.02 },
    { shadowWidth1080: 1, motionPreset: 'fade' },
    { backgroundEnabled: true, backgroundPadding1080: 10, backgroundOpacity: 0.05 },
    { textColor: '#000000', outlineColor: '#000000', shadowWidth1080: 2 },
    { highlightMode: 'word' },
  ];
  const colors = ['#000000', '#010101', '#7F207F', '#805080', '#FE00FE', '#FFFFFF'];
  const texts = ['សួស្តីកម្ពុជា', 'WATER', 'ខ្មែរ 123', 'Latin\nកម្ពុជា', 'AVATAR', 'ទី១\u00a0ទី២'];
  const pad = 96;
  const geometries = [[1920, 1080, 66], [1081, 1921, 66], [3840, 2160, 8], [1080, 1920, 66]];
  for (const [width, height, cases] of geometries) {
    const frames: NativeFrame[] = [];
    const labels: string[] = [];
    for (let index = 0; index < cases; index += 1) {
      const paint = paints[index % paints.length];
      const captions = [paint.highlightMode === 'word'
        ? (Math.floor(index / paints.length) % 2 ? highlight('សួស្តី', 'កម្ពុជា') : highlight('Hi', 'OK', true))
        : cue(texts[pick(texts.length)])];
      const settings: CaptionAppearance = {
        ...appearance, fontSize1080: 34 + pick(87), alignment: (['left', 'center', 'right'] as const)[pick(3)],
        positionBottomPct: 3 + pick(24), maxWidthPct: 52 + pick(49), motionDurationMs: 80 + 10 * pick(16),
        textColor: colors[pick(colors.length)], outlineColor: colors[pick(colors.length)],
        glowColor: colors[pick(colors.length)], backgroundColor: colors[pick(colors.length)],
        highlightColor: colors[pick(colors.length)], outlineWidth1080: pick(4), ...paint,
      };
      const intervals = rawIntervals(buildAssDocument(captions, settings, width, height)).filter(({ events }) => events.some(
        (event) => !event.includes('\\1a&HFF&\\3a&HFF&\\4a&HFF&'),
      ));
      assert.ok(intervals.length);
      const sampleIndices = new Set([pick(intervals.length)]);
      if (intervals.length > 1) {
        // Include a temporal edge and an independently seeded interval.
        sampleIndices.add(pick(2) ? 0 : intervals.length - 1);
      }
      for (const interval of sampleIndices) {
        frames.push(intervals[interval]);
        labels.push('configuration ' + index + ', interval ' + interval);
      }
    }
    const document = nativeDocument(width, height, pad, frames);
    const mapped = toSinglePassOverflowDocument(document);
    assert.ok(mapped);
    const canvasWidth = width + 2 * pad;
    const canvasHeight = height + 2 * pad;
    const dual = await nativeBounds(document, canvasWidth, canvasHeight, frames.length, 'dual');
    const single = await nativeBounds(mapped, canvasWidth, canvasHeight, frames.length, 'single');
    for (const [index, bounds] of single.entries()) {
      assert.deepEqual(bounds, dual[index], width + '×' + height + ' ' + labels[index]);
    }
  }
});
