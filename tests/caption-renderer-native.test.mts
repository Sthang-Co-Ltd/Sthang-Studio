import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { buildCaptionWordTiming, DEFAULT_CAPTION_APPEARANCE, type CaptionAppearance, type CaptionProject, type CaptionSegment, type CaptionWord, type TimedToken, type VideoExportCapabilities } from '@kcs/shared';

// Only synthetic media, isolated state, no API keys/network/Gemini calls. This suite is
// deliberately separate from portable unit tests and fails if native prerequisites are absent.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-native-test-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'absent.env');
const { config } = await import('../apps/server/src/config.js');
const { buildAssDocument, buildAssCaptionFilter, fontCapabilities, prepareCaptionFonts } = await import('../apps/server/src/services/caption-renderer.js');
const { renderCaptionPreview, parseCaptionPreviewInput, probeSetparamsAlphaMode, resetSetparamsAlphaModeCache } = await import('../apps/server/src/services/caption-preview.js');
const { CaptionOverflowError } = await import('../apps/server/src/services/caption-overflow.js');
const { renderCaptionedVideo, probeVideoExportCapabilities } = await import('../apps/server/src/services/video-export.js');
after(() => fs.rm(root, { recursive: true, force: true }));

const fonts = await fontCapabilities();
const font = fonts.find((item) => item.available && item.boldAvailable);
assert.ok(font, 'Native tests require a reviewed regular+bold Khmer font (Windows Khmer UI or Linux Noto Sans Khmer).');
const appearance = { ...DEFAULT_CAPTION_APPEARANCE, fontFamily: font.name };
function geometryFixtureAppearance(): CaptionAppearance {
  // These width/line-count fixtures require known metrics, not whichever Khmer
  // family sorts first on the machine. Other native tests retain broad font coverage.
  const family = process.platform === 'win32' ? 'Leelawadee UI' : process.platform === 'linux' ? 'Noto Sans Khmer' : font!.name;
  assert.ok(fonts.some((item) => item.name === family && item.available && item.boldAvailable), `Native geometry fixtures require ${family} regular and bold faces.`);
  return { ...appearance, fontFamily: family };
}
async function fontEvidence(family: string) {
  const selected = fonts.find((item) => item.name === family)!;
  const face = async (file: string) => ({ file: path.basename(file), sha256: createHash('sha256').update(await fs.readFile(file)).digest('hex') });
  return { family, regular: await face(selected.regularPath), bold: selected.boldPath ? await face(selected.boldPath) : null };
}
const source = { width: 640, height: 360, displayWidth: 640, displayHeight: 360, rotation: 0, durationMs: 4000, frameRate: 25, variableFrameRate: false, videoCodec: 'h264', pixelFormat: 'yuv420p', bitDepth: 8, hdr: 'sdr' as const, audioCodecs: [], audioStreams: 0 };
const capabilities: VideoExportCapabilities = { supported: true, source, fonts, subtitlesFilter: true, encoders: [], resolutions: [], availableDiskBytes: 0, warnings: [] };

function ffmpeg(args: string[], input?: Buffer) {
  return execFileSync(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { input, maxBuffer: 160 * 1024 * 1024, windowsHide: true, timeout: 30_000 });
}

function decodePng(png: string) {
  return ffmpeg(['-i', 'pipe:0', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], Buffer.from(png, 'base64'));
}

async function referenceFrame(captions: CaptionSegment[], style: CaptionAppearance, width: number, height: number, atMs: number, visibilityMask?: ReadonlySet<number>) {
  const dir = await fs.mkdtemp(path.join(root, 'reference-'));
  try {
    const file = path.join(dir, 'captions.ass');
    await fs.writeFile(file, buildAssDocument(captions, style, width, height, visibilityMask));
    const fontsDir = await prepareCaptionFonts(dir, style);
    return ffmpeg(['-f', 'lavfi', '-i', `color=0x204060:s=${width}x${height}:r=1,format=rgba`, '-vf', `settb=1/1000,setpts=${atMs},${buildAssCaptionFilter(file, fontsDir)}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function compareComposite(png: Buffer, direct: Buffer, label: string) {
  assert.equal(png.length, direct.length, label);
  let affected = 0;
  let totalError = 0;
  let largeErrors = 0;
  for (let offset = 0; offset < png.length; offset += 4) {
    const alpha = png[offset + 3] / 255;
    const nativePaint = [32, 64, 96].some((base, channel) => Math.abs(direct[offset + channel] - base) > 1);
    if (!alpha && !nativePaint) continue;
    affected += 1;
    for (let channel = 0; channel < 3; channel += 1) {
      const composited = Math.round(png[offset + channel] * alpha + [32, 64, 96][channel] * (1 - alpha));
      const error = Math.abs(composited - direct[offset + channel]);
      totalError += error;
      if (error > 6) largeErrors += 1;
    }
  }
  assert.ok(affected > 20, `${label}: must paint actual glyphs`);
  // Straight-alpha conversion and integer compositing can differ by a few code values.
  // A different font/position/size/box/shadow affects thousands of pixels, not that rounding.
  assert.ok(totalError / (affected * 3) < 1.5, `${label}: mean painted-pixel error ${totalError / (affected * 3)}`);
  assert.equal(largeErrors, 0, `${label}: unexpected geometry/color differences`);
}

const sample = 'កម្ពុជា CapCut 2026\nខ្មែរជាភាសារបស់យើង';
const cue = (text = sample): CaptionSegment[] => [{ id: 'first', startMs: 100, endMs: 2000, text }];
function spokenWordCue(): CaptionSegment[] {
  const caption: CaptionSegment = { id: 'spoken', startMs: 100, endMs: 900, text: 'ខ្មែរកម្ពុជា' };
  const tokens: TimedToken[] = [
    { id: 'khmer', text: 'ខ្មែរ', startMs: 180, endMs: 400, spaceBefore: false, timingSource: 'stt' },
    { id: 'cambodia', text: 'កម្ពុជា', startMs: 500, endMs: 780, spaceBefore: false, timingSource: 'stt' },
  ];
  const wordTiming = buildCaptionWordTiming(caption, tokens);
  assert.ok(wordTiming, 'native spoken-word fixture requires exact Khmer word offsets');
  return [{ ...caption, wordTiming }];
}

function assertSameAlpha(left: Buffer, right: Buffer, label: string) {
  assert.equal(left.length, right.length, label);
  let changed = 0;
  let maxDelta = 0;
  let totalDelta = 0;
  for (let offset = 3; offset < left.length; offset += 4) {
    const delta = Math.abs(left[offset] - right[offset]);
    if (!delta) continue;
    changed += 1;
    maxDelta = Math.max(maxDelta, delta);
    totalDelta += delta;
  }
  assert.equal(changed, 0, `${label}: ${changed} alpha pixels differ, max delta ${maxDelta}, total delta ${totalDelta}`);
}

test('native preview matches ASS rasterization across fonts, sizes, layouts and every appearance control', async () => {
  const styles: CaptionAppearance[] = [
    appearance,
    { ...appearance, bold: false, fontSize1080: 22, alignment: 'left', positionBottomPct: 3, maxWidthPct: 96, outlineWidth1080: 0, shadowWidth1080: 0 },
    { ...appearance, fontSize1080: 120, alignment: 'right', positionBottomPct: 82, maxWidthPct: 45, textColor: '#FF8000', outlineColor: '#1A80FF', outlineWidth1080: 12, shadowWidth1080: 12 },
    { ...appearance, backgroundEnabled: true, backgroundColor: '#2080F0', backgroundOpacity: 0.58, backgroundPadding1080: 8 },
    { ...appearance, backgroundEnabled: true, backgroundColor: '#FF0033', backgroundOpacity: 1, backgroundPadding1080: 28, outlineWidth1080: 0, shadowWidth1080: 0 },
    { ...appearance, backgroundEnabled: true, backgroundOpacity: 0.05, backgroundPadding1080: 0, outlineWidth1080: 5.5, shadowWidth1080: 8.5, fontSize1080: 71.3 },
  ];
  for (const [width, height] of [[640, 360], [360, 640], [1080, 1080]]) {
    for (const [index, style] of styles.entries()) {
      const caps = { ...capabilities, source: { ...source, displayWidth: width, displayHeight: height } };
      // The former extreme-position fixture paints above the frame. It must now
      // reject rather than compare two equally clipped images.
      if (index === 2) {
        await assert.rejects(renderCaptionPreview(parseCaptionPreviewInput({ captions: cue(), timesMs: [200], appearance: style, resolution: 'source' }), caps), CaptionOverflowError);
        continue;
      }
      const result = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue(), timesMs: [200], appearance: style, resolution: 'source' }), caps);
      const png = decodePng(result.frames[0].png);
      const reference = await referenceFrame(cue(), style, width, height, 200);
      compareComposite(png, reference, `${width}x${height}/style-${index}`);
    }
  }
});

test('native batch seeks respect gaps, overlaps and literal ASS-looking creator text', async () => {
  const captions = [...cue('កម្ពុជា \\N {\\bord50} CapCut'), { id: 'second', startMs: 500, endMs: 2500, text: 'Second line ខ្មែរ' }];
  const result = await renderCaptionPreview(parseCaptionPreviewInput({ captions, timesMs: [0, 100, 500, 2200, 2700], appearance, resolution: 'source' }), capabilities);
  assert.equal(result.frames[0].bounds, null);
  assert.equal(result.frames[4].bounds, null);
  for (const frame of result.frames.slice(1, 4)) compareComposite(decodePng(frame.png), await referenceFrame(captions, appearance, 640, 360, frame.atMs), `seek-${frame.atMs}`);
  assert.ok(result.frames[2].bounds!.height > result.frames[1].bounds!.height, 'overlapping captions are both rendered, not just the first match');
});

test('spoken-word highlight keeps full unspaced Khmer geometry static and changes paint only for the active word', async () => {
  const captions = spokenWordCue();
  const style = { ...appearance, highlightMode: 'word' as const, highlightColor: '#D7FF4F' };
  const highlighted = await renderCaptionPreview(parseCaptionPreviewInput({
    captions,
    timesMs: [120, 220, 450, 600, 820],
    appearance: style,
    resolution: 'source',
    focusIndices: [0],
  }), capabilities);
  const plain = await renderCaptionPreview(parseCaptionPreviewInput({
    captions,
    timesMs: [120],
    appearance,
    resolution: 'source',
    focusIndices: [0],
  }), capabilities);

  const baseline = decodePng(plain.frames[0].png);
  const frames = highlighted.frames.map((frame) => decodePng(frame.png));
  assert.deepEqual(highlighted.frames[0].focusBounds, plain.frames[0].focusBounds, 'enabling word paint must preserve native Khmer geometry');
  for (const frame of highlighted.frames) assert.deepEqual(frame.focusBounds, highlighted.frames[0].focusBounds, 'word paint must not move the forced-white native glyph mask');
  assertSameAlpha(frames[0], baseline, 'enabling word paint must preserve the native Khmer mask before speech');
  const maskBase = await referenceFrame(captions, style, 640, 360, 120, new Set([0]));
  const maskFirst = await referenceFrame(captions, style, 640, 360, 220, new Set([0]));
  const maskSecond = await referenceFrame(captions, style, 640, 360, 600, new Set([0]));
  assert.deepEqual(maskFirst, maskBase, 'first-word color must not change the native whole-text glyph mask');
  assert.deepEqual(maskSecond, maskBase, 'second-word color must not change the native whole-text glyph mask');

  assert.notEqual(highlighted.frames[1].png, highlighted.frames[0].png, 'first spoken word should change native paint');
  assert.equal(highlighted.frames[2].png, highlighted.frames[0].png, 'pause should restore the base caption paint');
  assert.notEqual(highlighted.frames[3].png, highlighted.frames[1].png, 'second spoken word should move the highlight without moving glyphs');
  assert.equal(highlighted.frames[4].png, highlighted.frames[0].png, 'after the final word the full cue should return to base paint');

  const document = buildAssDocument(captions, style, 640, 360);
  const dialogue = document.split('\n').filter((line) => line.startsWith('Dialogue:'));
  assert.ok(dialogue.length >= 5, 'word starts, ends and pauses should be explicit native paint intervals');
  assert.ok(dialogue.every((line) => line.includes('ខ្មែរ') && line.includes('កម្ពុជា')), 'every paint interval keeps the full caption block visible');
  assert.match(document, /\\1c&H4FFFD7&/);
  assert.doesNotMatch(document, /\\k(?:f|o)?\d/i, 'highlight uses static color spans, not karaoke fill/sweep tags');
});

test('marked partial and group tracks color only the supported glyphs with identical native geometry', async () => {
  const labels = ['ខ្មែរ', 'CapCut', '2026'];
  const text = labels.join('      ');
  const words: CaptionWord[] = labels.map((label, index) => {
    const startOffset = text.indexOf(label);
    return {
      id: label, startOffset, endOffset: startOffset + label.length, source: 'aligned', method: 'kfa',
      startMs: [180, 300, 500][index], endMs: [400, 450, 780][index],
    };
  });
  const [first, second, third] = words;
  const untimed = (word: CaptionWord): CaptionWord => ({
    id: word.id, startOffset: word.startOffset, endOffset: word.endOffset,
    startMs: null, endMs: null, source: 'estimated', needsReview: true, issue: 'no-fit',
  });
  const group: CaptionWord = {
    ...first, endOffset: second.endOffset, method: 'kfa-group',
    members: [[first.startOffset, first.endOffset], [second.startOffset, second.endOffset]],
  };
  const caption = cue(text)[0];
  const plain = {
    ...geometryFixtureAppearance(), highlightMode: 'off' as const, textColor: '#FFFFFF',
    outlineWidth1080: 0, shadowWidth1080: 0,
  };
  const highlighted = { ...plain, highlightMode: 'word' as const, highlightColor: '#D7FF4F' };
  const { width, height } = source;
  const render = (captions: CaptionSegment[], style: CaptionAppearance, timesMs: number[]) =>
    renderCaptionPreview(parseCaptionPreviewInput({ captions, timesMs, appearance: style, resolution: 'source' }), capabilities);
  const [baseFrame] = (await render([caption], plain, [120])).frames;
  const baseline = decodePng(baseFrame.png);
  const baseMask = await referenceFrame([caption], plain, width, height, 120, new Set([0]));
  const occupiedColumns: number[] = [];
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      if (baseline[(y * width + x) * 4 + 3] === 0) continue;
      occupiedColumns.push(x);
      break;
    }
  }
  const gaps = occupiedColumns.slice(1).map((x, index) => ({
    size: x - occupiedColumns[index] - 1, cut: x,
  })).sort((a, b) => b.size - a.size);
  assert.ok(gaps[1]?.size > 10, 'expected two clear gaps separating the three glyph runs');
  const cuts = [0, ...gaps.slice(0, 2).map(({ cut }) => cut).sort((a, b) => a - b), width];
  const timesMs = [120, 220, 450, 600, 820];
  const scenarios = [
    { name: 'partial', words: [first, untimed(second), third], lit: [[], [0], [], [2], []] },
    { name: 'group', words: [group, untimed(third)], lit: [[], [0, 1], [], [], []] },
  ];
  const white = [255, 255, 255];
  const lime = [215, 255, 79];
  const matchesColor = (pixels: Buffer, offset: number, color: number[]) =>
    color.every((channel, index) => Math.abs(pixels[offset + index] - channel) <= 5);
  // Both white and the reference background have green midway between red and
  // blue. Lime is distinguishable throughout the visible antialiased glyph.
  const hasLimeTint = (pixels: Buffer, offset: number) =>
    pixels[offset + 1] - (pixels[offset] + pixels[offset + 2]) / 2 > 15;

  await fs.mkdir(config.uploadDir, { recursive: true });
  const filename = 'marked-paint.mp4';
  const input = path.join(config.uploadDir, filename);
  ffmpeg(['-f', 'lavfi', '-i', 'color=0x204060:s=640x360:r=25:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input]);
  const size = (await fs.stat(input)).size;
  const mp4Samples = [160, 200, 360, 400, 480, 520, 760, 800];
  for (const scenario of scenarios) {
    const marked: CaptionSegment = {
      ...caption, wordTiming: { version: 1, evidence: 2, text, words: scenario.words },
    };
    const { frames } = await render([marked], highlighted, timesMs);
    assert.deepEqual(frames.map(({ atMs }) => atMs), timesMs);
    for (const [index, frame] of frames.entries()) {
      const rgba = decodePng(frame.png);
      const label = `${scenario.name}/${frame.atMs}`;
      assert.deepEqual(frame.bounds, baseFrame.bounds, label);
      const direct = await referenceFrame([marked], highlighted, width, height, frame.atMs);
      // Preview reconstructs alpha from black and white composites. The base
      // renderer already gives colored antialiasing different alpha values.
      // Force white in the real ASS painter to compare coverage pixel for pixel.
      assert.deepEqual(await referenceFrame([marked], highlighted, width, height, frame.atMs, new Set([0])), baseMask, label);
      for (let band = 0; band < labels.length; band += 1) {
        const lit = scenario.lit[index].includes(band);
        const color = lit ? lime : white;
        let previewColorPixels = 0;
        let assColorPixels = 0;
        let previewLimePixels = 0;
        let assLimePixels = 0;
        for (let y = 0; y < height; y += 1) {
          for (let x = cuts[band]; x < cuts[band + 1]; x += 1) {
            const offset = (y * width + x) * 4;
            if (rgba[offset + 3] >= 250 && matchesColor(rgba, offset, color)) previewColorPixels += 1;
            if (matchesColor(direct, offset, color)) assColorPixels += 1;
            if (rgba[offset + 3] >= 16 && hasLimeTint(rgba, offset)) previewLimePixels += 1;
            if (hasLimeTint(direct, offset)) assLimePixels += 1;
          }
        }
        assert.ok(previewColorPixels > 20 && assColorPixels > 20, `${label}: wrong paint on ${labels[band]}`);
        if (!lit) {
          assert.equal(previewLimePixels + assLimePixels, 0, `${label}: highlight leaked onto ${labels[band]}`);
        }
      }
    }
    const project: CaptionProject = {
      id: `marked-paint-${scenario.name}`, title: 'Synthetic marked paint', mode: 'phrase', transcript: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      media: { filename, originalName: filename, mimeType: 'video/mp4', size, url: '/media/' + filename },
      captions: [marked], captionAppearance: highlighted,
    };
    const exported = await renderCaptionedVideo(project, [marked], highlighted, { encoder: 'software', quality: 'high' });
    const output = path.join(config.exportDir, exported.filename);
    const presentationTimes = JSON.parse(execFileSync(config.ffprobePath, [
      '-v', 'error', '-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time',
      '-of', 'json', output,
    ], { encoding: 'utf8', windowsHide: true })).frames.map((frame: { best_effort_timestamp_time: string }) =>
      Math.round(Number(frame.best_effort_timestamp_time) * 1_000));
    const bytes = ffmpeg(['-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
    const frameSize = width * height * 4;
    assert.equal(bytes.length, presentationTimes.length * frameSize);
    const native = await render([marked], highlighted, mp4Samples);
    for (const [index, atMs] of mp4Samples.entries()) {
      const frameIndex = presentationTimes.indexOf(atMs);
      assert.ok(frameIndex >= 0, `Missing presentation frame at ${atMs} ms`);
      const encoded = bytes.subarray(frameIndex * frameSize, (frameIndex + 1) * frameSize);
      const exact = decodePng(native.frames[index].png);
      const box = native.frames[index].bounds!;
      const firstLit = atMs >= 180 && atMs < 400;
      const thirdLit = scenario.name === 'partial' && atMs >= 500 && atMs < 780;
      const expected = [firstLit, firstLit && scenario.name === 'group', thirdLit];
      let absoluteError = 0;
      let compared = 0;
      for (let band = 0; band < labels.length; band++) {
        let colored = 0;
        let whitePixels = 0;
        for (let y = box.y; y < box.y + box.height; y++) {
          for (let x = Math.max(box.x, cuts[band]); x < Math.min(box.x + box.width, cuts[band + 1]); x++) {
            const offset = (y * width + x) * 4;
            if (encoded[offset + 1] > 194 && encoded[offset + 2] < 135 && hasLimeTint(encoded, offset)) colored++;
            if ([0, 1, 2].every((channel) => encoded[offset + channel] > 220)) whitePixels++;
            const alpha = exact[offset + 3] / 255;
            for (const [channel, base] of [32, 64, 96].entries()) {
              absoluteError += Math.abs(encoded[offset + channel] - (exact[offset + channel] * alpha + base * (1 - alpha)));
              compared++;
            }
          }
        }
        const sample = `${scenario.name} / ${atMs} ms / ${labels[band]}`;
        if (expected[band]) assert.ok(colored > 20, `${sample} must contain lime glyphs`);
        else {
          assert.ok(whitePixels > 20, `${sample} must retain white glyphs`);
          assert.ok(colored <= 3, `${sample} contains unexpected lime paint`);
        }
      }
      assert.ok(absoluteError / compared < 8, `${scenario.name} MP4 and native preview disagree at ${atMs} ms`);
    }

  }
});

test('default mixed Khmer and Latin captions stay on one line until appearance narrows the layout', async () => {
  const appearance = geometryFixtureAppearance();
  const portraitCaps = { ...capabilities, source: { ...source, displayWidth: 360, displayHeight: 640 } };
  for (const text of ['កម្ពុជាខ្មែរ CapCut', 'កម្ពុជាខ្មែរ caption', 'កម្ពុជាខ្មែរ generate']) {
    const oneLine = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue(text), timesMs: [200], appearance, resolution: 'source' }), portraitCaps);
    const explicitTwoLines = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue(text.replace(' ', '\n')), timesMs: [200], appearance, resolution: 'source' }), portraitCaps);
    assert.ok(oneLine.frames[0].bounds && explicitTwoLines.frames[0].bounds);
    assert.ok(oneLine.frames[0].bounds!.height < explicitTwoLines.frames[0].bounds!.height * 0.75, `${text}: default appearance should keep measured text on one line when it fits`);
  }

  const narrowed = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue('កម្ពុជាខ្មែរ CapCut'), timesMs: [200], appearance: { ...appearance, maxWidthPct: 45 }, resolution: 'source' }), portraitCaps);
  const defaultWidth = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue('កម្ពុជាខ្មែរ CapCut'), timesMs: [200], appearance, resolution: 'source' }), portraitCaps);
  assert.ok(narrowed.frames[0].bounds && defaultWidth.frames[0].bounds);
  assert.ok(narrowed.frames[0].bounds!.height > defaultWidth.frames[0].bounds!.height * 1.35, 'reducing Max width should still allow the creator to produce a wrapped layout');
});

test('native filter paths preserve short Windows and POSIX escaping byte for byte', () => {
  assert.equal(
    buildAssCaptionFilter(String.raw`C:\Creator's [clips]\captions.ass`, String.raw`C:\Creator's [clips]\fonts`),
    String.raw`ass=filename='C\:/Creator'\\\''s [clips]/captions.ass':fontsdir='C\:/Creator'\\\''s [clips]/fonts':shaping=complex:alpha=1`,
  );
  assert.equal(
    buildAssCaptionFilter("/tmp/Creator's [clips]/captions.ass", "/tmp/Creator's [clips]/fonts"),
    String.raw`ass=filename='/tmp/Creator'\\\''s [clips]/captions.ass':fontsdir='/tmp/Creator'\\\''s [clips]/fonts':shaping=complex:alpha=1`,
  );
  const longPosixDirectory = `/tmp/${'captions/'.repeat(30)}[clips]`;
  assert.equal(
    buildAssCaptionFilter(`${longPosixDirectory}/captions.ass`, `${longPosixDirectory}/fonts`),
    `ass=filename='${longPosixDirectory}/captions.ass':fontsdir='${longPosixDirectory}/fonts':shaping=complex:alpha=1`,
  );
});

test('native filter paths survive apostrophes, spaces and filtergraph punctuation', async () => {
  const dir = path.join(root, "creator's [captions], v2;");
  await fs.mkdir(dir);
  const file = path.join(dir, 'captions.ass');
  await fs.writeFile(file, buildAssDocument(cue(), appearance, 640, 360));
  const fontsDir = await prepareCaptionFonts(dir, appearance);
  assert.doesNotThrow(() => ffmpeg(['-f', 'lavfi', '-i', 'color=black:s=640x360:r=1', '-vf', buildAssCaptionFilter(file, fontsDir), '-frames:v', '1', '-f', 'null', '-']));
});

test('cancelled and rejected previews clean up after the native child has actually started', async (t) => {
  const input = parseCaptionPreviewInput({ captions: cue(), timesMs: [100], appearance, resolution: '2160p' });
  const controller = new AbortController();
  let nativeStarted = false;
  const spawn = childProcess.spawn;
  const hook = t.mock.method(childProcess, 'spawn', (executable: string, args: string[], options: childProcess.SpawnOptions) => {
    const child = spawn(executable, args, options);
    if (args.includes('-fps_mode')) child.once('spawn', () => { nativeStarted = true; controller.abort(); });
    return child;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(renderCaptionPreview(input, capabilities, controller.signal), /Caption preview cancelled|operation was aborted/);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(nativeStarted, true, 'must exercise a running native child');
  await assert.rejects(renderCaptionPreview({ ...input, appearance: { ...appearance, fontFamily: 'Missing Font' } }, capabilities), /unavailable/);
  const remaining = await fs.readdir(path.join(config.exportDir, '.working')).catch(() => []);
  assert.deepEqual(remaining.filter((name) => !name.startsWith('preview-fonts-')), []);
  assert.ok(remaining.length <= 4, 'only bounded font staging may survive a preview');
  for (const name of remaining) {
    const staged = await fs.readdir(path.join(config.exportDir, '.working', name));
    assert.ok(staged.every((file) => /^(regular|bold)\.(ttf|otf|ttc)$/.test(file)), 'retained scratch contains fonts only');
  }
});

test('real MP4 export matches spoken-word native preview and accepts valid small files without modifying the source', async () => {
  await fs.mkdir(config.uploadDir, { recursive: true });
  const filename = 'synthetic.mp4';
  const input = path.join(config.uploadDir, filename);
  ffmpeg(['-f', 'lavfi', '-i', 'color=0x204060:s=640x360:r=25:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input]);
  const original = await fs.readFile(input);
  const captions = spokenWordCue();
  const style = { ...appearance, highlightMode: 'word' as const, highlightColor: '#D7FF4F' };
  const project: CaptionProject = { id: 'native-fixture', title: 'Synthetic renderer test', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), media: { filename, originalName: filename, mimeType: 'video/mp4', size: original.length, url: `/media/${filename}` }, transcript: null, captions, mode: 'phrase', captionAppearance: style };
  const caps = await probeVideoExportCapabilities(project);
  assert.ok(caps.supported, caps.blockingReason);
  const rendered = await renderCaptionedVideo(project, captions, style, { encoder: 'software', quality: 'high' });
  assert.ok(rendered.sizeBytes > 0 && rendered.sizeBytes < 16_384, 'fixture exercises valid small-file verification');
  assert.equal(createHash('sha256').update(await fs.readFile(input)).digest('hex'), createHash('sha256').update(original).digest('hex'));
  const raw = ffmpeg(['-ss', '0.2', '-i', path.join(config.exportDir, rendered.filename), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  const preview = await renderCaptionPreview(parseCaptionPreviewInput({ captions, timesMs: [200], appearance: style, resolution: 'source' }), caps);
  const pixels = decodePng(preview.frames[0].png);
  const box = preview.frames[0].bounds!;
  let error = 0, count = 0;
  for (let y = box.y; y < box.y + box.height; y += 1) for (let x = box.x; x < box.x + box.width; x += 1) {
    const offset = (y * 640 + x) * 4; const alpha = pixels[offset + 3] / 255;
    for (let channel = 0; channel < 3; channel += 1) { error += Math.abs(raw[offset + channel] - (pixels[offset + channel] * alpha + [32,64,96][channel] * (1 - alpha))); count += 1; }
  }
  assert.ok(error / count < 8, `lossy MP4 caption region differs unexpectedly: ${error / count}`);
  const outputsBefore = await fs.readdir(config.exportDir);
  await assert.rejects(renderCaptionedVideo(project, cue('SUBSCRIPTION'.repeat(12)), { ...style, fontSize1080: 120 }, { encoder: 'software', quality: 'high' }), CaptionOverflowError);
  assert.deepEqual(await fs.readdir(config.exportDir), outputsBefore, 'blocked layout must not leave an output file');
});


test('Review Focus isolates selected overlapping cues without altering preview or export pixels', async () => {
  const captions = [...cue('កម្ពុជា CapCut'), { id: 'second', startMs: 500, endMs: 2500, text: 'Second caption ខ្មែរ' }];
  const input = parseCaptionPreviewInput({ captions, timesMs: [600], appearance, resolution: 'source' });
  const normal = await renderCaptionPreview(input, capabilities);
  const first = await renderCaptionPreview({ ...input, focusIndices: [0] }, capabilities);
  const second = await renderCaptionPreview({ ...input, focusIndices: [1] }, capabilities);
  assert.equal(first.frames[0].png, normal.frames[0].png);
  assert.equal(second.frames[0].png, normal.frames[0].png);
  assert.ok(first.frames[0].focusBounds && second.frames[0].focusBounds);
  assert.ok(first.frames[0].focusBounds.y < second.frames[0].focusBounds.y);
  assert.ok(first.frames[0].focusBounds.height < normal.frames[0].bounds!.height);
  assert.ok(second.frames[0].focusBounds.height < normal.frames[0].bounds!.height);
});


test('selected output resolutions use the same native font geometry rather than a source-size CSS approximation', async () => {
  const style = { ...appearance, fontSize1080: 71.3, backgroundEnabled: true, shadowWidth1080: 8.5 };
  for (const resolution of ['720p', '1080p', '1440p', '2160p'] as const) {
    const result = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue(), timesMs: [200], appearance: style, resolution }), capabilities);
    assert.notEqual(result.width, source.displayWidth);
    compareComposite(decodePng(result.frames[0].png), await referenceFrame(cue(), style, result.width, result.height, 200), resolution);
  }
});

test('native preview concurrency is bounded and cancelled work frees both slots', async () => {
  const input = parseCaptionPreviewInput({ captions: cue(), timesMs: [100], appearance, resolution: 'source' });
  const controllers = [new AbortController(), new AbortController()];
  const pending = controllers.map((controller) => renderCaptionPreview(input, capabilities, controller.signal));
  const settled = Promise.allSettled(pending);
  try {
    await assert.rejects(renderCaptionPreview(input, capabilities), /preview is busy/);
  } finally {
    controllers.forEach((controller) => controller.abort());
    await settled;
  }
  const retry = await renderCaptionPreview(input, capabilities);
  assert.ok(retry.frames[0].bounds);
});

test('FFmpeg 7.1 uses the compatible alpha rendering path', async (t) => {
  const ffmpeg71Path = path.join(os.tmpdir(), 'ffmpeg-7.1-essentials_build', 'bin', 'ffmpeg.exe');
  try {
    await fs.access(ffmpeg71Path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('Optional FFmpeg 7.1 fixture is absent');
    throw error;
  }
  resetSetparamsAlphaModeCache();
  const supports71 = await probeSetparamsAlphaMode(ffmpeg71Path);
  assert.equal(supports71, false, 'Tested FFmpeg 7.1 build must be detected as lacking setparams=alpha_mode');

  // Test that the compatible rendering path succeeds on the tested 7.1 build
  const originalFfmpeg = config.ffmpegPath;
  try {
    config.ffmpegPath = ffmpeg71Path;
    resetSetparamsAlphaModeCache();
    const input = parseCaptionPreviewInput({ captions: cue(), timesMs: [200], appearance, resolution: 'source' });
    const result = await renderCaptionPreview(input, capabilities);
    assert.equal(result.frames.length, 1);
    assert.ok(result.frames[0].bounds);
    const png = decodePng(result.frames[0].png);
    const reference = await referenceFrame(cue(), appearance, 640, 360, 200);
    compareComposite(png, reference, 'ffmpeg-7.1-compatible-path');
  } finally {
    config.ffmpegPath = originalFfmpeg;
    resetSetparamsAlphaModeCache();
  }
});

test('unsupported runtime without subtitlesFilter fails explicitly and actionably', async () => {
  const input = parseCaptionPreviewInput({ captions: cue(), timesMs: [100], appearance, resolution: 'source' });
  const unsupportedCaps: VideoExportCapabilities = {
    ...capabilities,
    subtitlesFilter: false,
    blockingReason: 'This FFmpeg installation cannot guarantee correct Khmer shaping.',
  };
  await assert.rejects(
    renderCaptionPreview(input, unsupportedCaps),
    /cannot render the caption preview\. Run System check/,
  );
});

test('font-size reflow keeps screenshot English words whole when real glyphs fit', async (t) => {
  const style = { ...geometryFixtureAppearance(), bold: false, fontSize1080: 96, maxWidthPct: 82, outlineWidth1080: 0, shadowWidth1080: 0 };
  const caps = { ...capabilities, source: { ...source, displayWidth: 640, displayHeight: 1080 } };
  t.diagnostic(JSON.stringify({ requestedFont: await fontEvidence(style.fontFamily), bold: style.bold, fontSize1080: style.fontSize1080, frame: [640, 1080], maxWidthPct: style.maxWidthPct }));
  for (const [word, broken] of [['SUBSCRIPTION', 'SUBSCRI\nPTION'], ['GENERATE', 'GENERAT\nE'], ['RECOMMEND', 'RECOMME\nND']]) {
    const whole = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue(word), timesMs: [200], appearance: style, resolution: 'source' }), caps);
    const split = await renderCaptionPreview(parseCaptionPreviewInput({ captions: cue(broken), timesMs: [200], appearance: style, resolution: 'source' }), caps);
    t.diagnostic(JSON.stringify({ word, whole: whole.frames[0].bounds, split: split.frames[0].bounds }));
    assert.ok(whole.frames[0].bounds && split.frames[0].bounds);
    assert.ok(whole.frames[0].bounds!.height < split.frames[0].bounds!.height * 0.75, `${word}: must remain one native line`);
    assert.ok(whole.frames[0].bounds!.width <= 640 * 0.82, `${word}: measured glyphs fit the saved width`);
    compareComposite(decodePng(whole.frames[0].png), await referenceFrame(cue(word), style, 640, 1080, 200), word);
  }
});

test('Khmer native line layout reflows at linguistic words as width and size change', async (t) => {
  const fixtureAppearance = geometryFixtureAppearance();
  t.diagnostic(JSON.stringify({ requestedFont: await fontEvidence(fixtureAppearance.fontFamily), bold: false, frame: [640, 480] }));
  const captions = cue('ខ្ញុំចូលចិត្តប្រទេសកម្ពុជាខ្លាំងណាស់');
  const caps = { ...capabilities, source: { ...source, displayWidth: 640, displayHeight: 480 } };
  const render = async (fontSize1080: number, maxWidthPct: number) => {
    const style = { ...fixtureAppearance, bold: false, fontSize1080, maxWidthPct, outlineWidth1080: 0, shadowWidth1080: 0 };
    const result = await renderCaptionPreview(parseCaptionPreviewInput({ captions, timesMs: [200], appearance: style, resolution: 'source' }), caps);
    t.diagnostic(JSON.stringify({ fontSize1080, maxWidthPct, bounds: result.frames[0].bounds }));
    compareComposite(decodePng(result.frames[0].png), await referenceFrame(captions, style, 640, 480, 200), `Khmer ${fontSize1080}/${maxWidthPct}`);
    return result.frames[0].bounds!;
  };
  const wide = await render(108, 82);
  const narrow = await render(108, 45);
  const small = await render(56, 45);
  assert.ok(narrow.width <= 640 * 0.45, 'complete Khmer words must reflow inside the selected region');
  assert.ok(narrow.height > wide.height * 1.5, 'narrower width must cause native line reflow');
  assert.ok(small.height < narrow.height, 'reducing font size must recompute the native line layout');
});

test('word-break markers preserve native Khmer highlighting across available font families and decoration', async () => {
  const captions = spokenWordCue();
  for (const family of fonts.filter((candidate) => candidate.available && candidate.boldAvailable)) {
    const style = { ...appearance, fontFamily: family.name, fontSize1080: 96, highlightMode: 'word' as const, backgroundEnabled: true, glowEnabled: true, motionPreset: 'soft-pop' as const };
    const beforeSpeech = await referenceFrame(captions, style, 640, 360, 120, new Set([0]));
    // Resting geometry avoids deliberately comparing different motion scales.
    const first = await referenceFrame(captions, style, 640, 360, 300, new Set([0]));
    const second = await referenceFrame(captions, style, 640, 360, 600, new Set([0]));
    assert.notDeepEqual(beforeSpeech, first, `${family.name}: motion must remain active before resting geometry`);
    assert.deepEqual(first, second, `${family.name}: highlight changes paint, never the native Khmer glyph mask`);
  }
});

test('unsafe whole words block one-shot, persistent preview and styled ASS without transport fallback', async () => {
  const { disposePersistentCaptionPreviews, persistentPreviewDiagnostics } = await import('../apps/server/src/services/persistent-caption-preview.js');
  const { defaultCaptionHandoffDependencies } = await import('../apps/server/src/services/caption-handoff.js');
  const caps = { ...capabilities, source: { ...source, displayWidth: 360, displayHeight: 640 } };
  const style = { ...geometryFixtureAppearance(), fontSize1080: 120, bold: false, outlineWidth1080: 0, shadowWidth1080: 0 };
  const input = parseCaptionPreviewInput({ captions: cue('WIDESTWINDOW'), appearance: style, timesMs: [200], resolution: 'source' });
  await assert.rejects(renderCaptionPreview(input, caps), CaptionOverflowError);
  const before = persistentPreviewDiagnostics().fallbacks;
  try {
    const scope = { projectId: 'overflow-regression', mediaIdentity: 'fixture' };
    const smaller = { ...input, appearance: { ...style, fontSize1080: 64 } };
    await renderCaptionPreview(smaller, caps, undefined, scope);
    const starts = persistentPreviewDiagnostics().starts;
    await assert.rejects(renderCaptionPreview(input, caps, undefined, scope),
      (error) => error instanceof CaptionOverflowError && error.kind === 'overflow');
    assert.equal(persistentPreviewDiagnostics().fallbacks, before);
    assert.equal(persistentPreviewDiagnostics().workers, 1);
    const safe = await renderCaptionPreview(smaller, caps, undefined, scope);
    assert.equal(persistentPreviewDiagnostics().starts, starts);
    assert.ok(safe.frames[0].bounds);
    await assert.rejects(Promise.resolve(defaultCaptionHandoffDependencies().buildAss(input.captions, style, 360, 640, 'overflow-regression')), CaptionOverflowError);
  } finally { await disposePersistentCaptionPreviews('overflow-regression'); }
});

test('styled ASS preflight admission is bounded and cancellation releases its slot and scratch', async (t) => {
  const { defaultCaptionHandoffDependencies } = await import('../apps/server/src/services/caption-handoff.js');
  const dependencies = defaultCaptionHandoffDependencies();
  const controller = new AbortController();
  let entered!: () => void;
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const write = fs.writeFile.bind(fs);
  let scratch = '';
  t.mock.method(fs, 'writeFile', (async (file: any, ...args: any[]) => {
    if (path.basename(String(file)) === 'bounds.ass' && !scratch) {
      scratch = path.dirname(String(file));
      entered();
      await gate;
    }
    return (write as any)(file, ...args);
  }) as typeof fs.writeFile);
  const first = Promise.resolve(dependencies.buildAss(cue('hello'), appearance, 640, 360, 'handoff-cancel', controller.signal));
  const cancelled = assert.rejects(first, /cancelled|abort/i);
  await writing;
  await assert.rejects(Promise.resolve(dependencies.buildAss(cue('hello'), appearance, 640, 360)), /export is busy/);
  controller.abort();
  release();
  await cancelled;
  await assert.rejects(fs.stat(scratch), { code: 'ENOENT' });
  assert.match(await dependencies.buildAss(cue('hello'), appearance, 640, 360), /Dialogue:/);
});
