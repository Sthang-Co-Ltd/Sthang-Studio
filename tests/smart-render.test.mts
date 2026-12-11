import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { SmartReExportInput, SmartRenderIdentityInput, SmartRenderManifest } from '../apps/server/src/services/smart-render.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sthang-smart-render-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'unused.env');
const { config } = await import('../apps/server/src/config.js');
const { buildAssCaptionFilter } = await import('../apps/server/src/services/caption-renderer.js');
const {
  buildSmartConcatList, buildSmartRenderGridArgs, computeSegmentSignatures, computeSmartRenderIdentity,
  evaluateSmartRenderEligibility, findMatchingSmartRenderManifest, hashSmartRenderFontDirectory, inspectPacketIdrAt,
  isPacketIdrNal, parseAssDialogueLines, parseNalLengthSize, planDirtySegmentRuns, ptsToUs, readSmartRenderFfmpegVersion,
  recordSmartRenderManifest, shouldEmitSmartRenderGrid, trySmartReExport,
} = await import('../apps/server/src/services/smart-render.js');

const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 160
PlayResY: 96

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,15,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,5,5,5,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

function cue(start: string, end: string, text: string) {
  return `Dialogue: 0,0:${start},0:${end},Default,,0,0,0,,${text}`;
}

function ass(...lines: string[]) {
  return `${[header, ...lines].join('\n')}\n`;
}

const grid = [0, 4, 8, 12, 16, 20];
const oldLines = [cue('00:01.00', '00:02.00', 'first'), cue('00:05.00', '00:06.00', 'edit'),
  cue('00:09.00', '00:10.00', 'move'), cue('00:17.00', '00:18.00', 'delete')];

test('ASS signatures preserve dialogue order, ignore comments, and invalidate header edits', () => {
  const baseline = ass(...oldLines);
  const { header: parsedHeader, dialogueLines } = parseAssDialogueLines(baseline.replaceAll('\n', '\r\n'));
  assert.equal(parsedHeader, `${header}\n`);
  assert.deepEqual(dialogueLines[0], { startSec: 1, endSec: 2, line: oldLines[0] });
  assert.throws(() => parseAssDialogueLines(ass('Dialogue: 0,invalid,reversed,Default')), /ASS timing/);
  const signatures = computeSegmentSignatures(baseline, grid);
  assert.deepEqual(computeSegmentSignatures(ass(...oldLines, 'Comment: anything'), grid), signatures);
  assert.ok(computeSegmentSignatures(baseline.replace('Arial,15', 'Arial,16'), grid).every((sig, i) => sig !== signatures[i]));
  const sameSegment = [cue('00:01.00', '00:02.00', 'one'), cue('00:01.00', '00:02.00', 'two')];
  assert.notEqual(computeSegmentSignatures(ass(...sameSegment), grid)[0], computeSegmentSignatures(ass(...sameSegment.reverse()), grid)[0]);
});

test('dirty runs cover editing, moving across the grid, deletion and insertion', () => {
  const previous = computeSegmentSignatures(ass(...oldLines), grid).map((sig, i) => ({ startPts: grid[i], frameIndex: i * 96, sig }));
  const changed = computeSegmentSignatures(ass(oldLines[0], cue('00:05.00', '00:06.00', 'edited'),
    cue('00:13.00', '00:14.00', 'move'), cue('00:21.00', '00:22.00', 'new')), grid);
  assert.deepEqual(planDirtySegmentRuns(previous, changed, 500), {
    dirtyRuns: [{ startSegIdx: 1, endSegIdx: 6 }], dirtyRatio: 404 / 500,
  });
  const deletion = computeSegmentSignatures(ass(oldLines[0], oldLines[1], oldLines[2]), grid);
  assert.deepEqual(planDirtySegmentRuns(previous, deletion), { dirtyRuns: [{ startSegIdx: 4, endSegIdx: 5 }], dirtyRatio: 1 / 6 });
  assert.deepEqual(planDirtySegmentRuns(previous, previous.map(({ sig }) => sig), 500), { dirtyRuns: [], dirtyRatio: 0 });
  assert.throws(() => planDirtySegmentRuns(previous, []), /segment count/);
});

test('ASS margin is strict at both 50 ms boundaries', () => {
  const empty = computeSegmentSignatures(ass(), [0, 4]);
  assert.equal(computeSegmentSignatures(ass(cue('00:01.00', '00:03.95', 'a')), [0, 4])[1], empty[1]);
  assert.notEqual(computeSegmentSignatures(ass(cue('00:01.00', '00:03.96', 'a')), [0, 4])[1], empty[1]);
  assert.equal(computeSegmentSignatures(ass(cue('00:04.05', '00:05.00', 'b')), [0, 4])[0], empty[0]);
  assert.notEqual(computeSegmentSignatures(ass(cue('00:04.04', '00:05.00', 'b')), [0, 4])[0], empty[0]);
});

test('cold grid has strict end boundaries and remains below the Windows argument limit', () => {
  assert.deepEqual(buildSmartRenderGridArgs(12_000), ['-force_key_frames', '0,4,8', '-forced-idr', '1']);
  assert.equal(buildSmartRenderGridArgs(12_001)[1], '0,4,8,12');
  const maxGrid = buildSmartRenderGridArgs(10_800_000)[1];
  assert.equal(maxGrid.split(',').length, 2700);
  assert.ok(maxGrid.endsWith(',10796') && maxGrid.length < 16_000);
  assert.equal(shouldEmitSmartRenderGrid('win32', 'hevc_nvenc', 10_800_000), true);
  assert.equal(shouldEmitSmartRenderGrid('win32', 'h264_nvenc', 10_800_001), false);
  assert.equal(shouldEmitSmartRenderGrid('win32', 'libx264', 12_000), true);
  assert.equal(shouldEmitSmartRenderGrid('win32', 'libx264', 11_999), false);
  assert.equal(shouldEmitSmartRenderGrid('win32', 'libx265', 12_000), false);
  assert.equal(shouldEmitSmartRenderGrid('darwin', 'libx264', 12_000), false);
});

test('identity is canonical, independent of job-local filenames, and sensitive to render inputs', async () => {
  const directory = await fs.mkdtemp(path.join(root, 'fonts-'));
  await fs.writeFile(path.join(directory, 'glyphs.ttf'), 'original font bytes');
  const fontDirectorySha256 = await hashSmartRenderFontDirectory(directory);
  const input: SmartRenderIdentityInput = {
    ffmpegPath: 'ffmpeg', ffmpegVersion: 'ffmpeg version fixture\nsecond line',
    sourceMedia: { filename: 'source.mp4', size: 20, originalName: 'original.mp4' },
    decodeMode: 'cpu',
    renderArgs: {
      width: 160, height: 96, videoFilters: ['scale=160:96:flags=lanczos', 'setsar=1', 'ass=<ASS>:fontsdir=<FONTS>'],
      fontDirectorySha256, encoderArgs: ['-c:v', 'libx264'], colorArgs: ['-color_range', 'tv'], audioArgs: ['-c:a', 'copy'],
      fpsMode: 'vfr', metadataArgs: ['-metadata:s:v:0', 'rotate=0'],
    },
  };
  const hash = computeSmartRenderIdentity(input);
  assert.equal(computeSmartRenderIdentity({ ...input, ffmpegVersion: 'ffmpeg version fixture\nchanged',
    sourceMedia: { originalName: 'original.mp4', size: 20, filename: 'source.mp4' } }), hash);
  assert.notEqual(computeSmartRenderIdentity({ ...input, decodeMode: 'nvdec' }), hash);
  assert.notEqual(computeSmartRenderIdentity({ ...input, ffmpegVersion: 'new FFmpeg version' }), hash);
  await fs.writeFile(path.join(directory, 'glyphs.ttf'), 'modified font bytes');
  assert.notEqual(computeSmartRenderIdentity({ ...input, renderArgs: {
    ...input.renderArgs, fontDirectorySha256: await hashSmartRenderFontDirectory(directory),
  } }), hash);
  for (const key of ['videoFilters', 'encoderArgs', 'colorArgs', 'audioArgs', 'metadataArgs'] as const) {
    assert.notEqual(computeSmartRenderIdentity({ ...input, renderArgs: { ...input.renderArgs, [key]: [] } }), hash, key);
  }
});

test('timestamp conversion rounds in integer microseconds with signed inputs', () => {
  assert.equal(ptsToUs(-1, 1, 3), -333333);
  assert.equal(ptsToUs(-1, 1, 128), -7813);
  assert.equal(ptsToUs(1, 1, 128), 7813);
  assert.equal(ptsToUs(98765432109, 1001, 30000), 3295473251370300);
});

test('concat durations telescope and output remains UTF-8', () => {
  assert.throws(() => ptsToUs(987654321098, 1001, 30000), /out of range/);
  const output = buildSmartConcatList([
    { kind: 'unchanged', filePath: "C:\\វីដេអូ\\it's cold.mp4", startPts: 0, endPts: 4, previousDts: 0, nextDts: 1 },
    { kind: 'rendered', filePath: 'C:\\run.mp4', startPts: 4, runFirstPts: 4, endPts: 8 },
    { kind: 'unchanged', filePath: "C:\\វីដេអូ\\it's cold.mp4", startPts: 8 },
  ], { num: 1, den: 3 });
  assert.equal(output, [
    'ffconcat version 1.0', "file 'C:/វីដេអូ/it'\\''s cold.mp4'", 'inpoint 0us', 'outpoint 166666us', 'duration 1333333us',
    "file 'C:/run.mp4'", 'inpoint 1333333us', 'duration 1333334us',
    "file 'C:/វីដេអូ/it'\\''s cold.mp4'", 'inpoint 2666667us', '',
  ].join('\n'));
  assert.throws(() => buildSmartConcatList([{ kind: 'unchanged', filePath: 'literal\nnewline', startPts: 0 }], { num: 1, den: 3 }));
});

test('eligibility identifies each clean cold-fallback reason', () => {
  const base: Parameters<typeof evaluateSmartRenderEligibility>[0] = {
    platform: 'win32', encoder: 'libx264', durationMs: 12_000, settings: { frameRate: 'source' },
    source: { container: 'mov,mp4,m4a', codec: 'h264', sampleAspectRatio: 1, fieldOrder: 'progressive', firstPts: 0,
      sourceFrameCount: 288, uniquePts: true },
    prior: { firstPts: 0, sourceFrameCount: 288, shaMatches: true }, dirtyFrameRatio: 0.65,
    dirtyRuns: [{ startSegIdx: 0, endSegIdx: 1 }],
  };
  assert.equal(evaluateSmartRenderEligibility(base).eligible, true);
  const cases: Array<[Partial<typeof base>, string]> = [
    [{ platform: 'darwin' }, 'unsupported-platform'], [{ encoder: 'libx265' }, 'unsupported-encoder'],
    [{ durationMs: 11_999 }, 'unsupported-duration'], [{ settings: { frameRate: 24 } }, 'fixed-output-frame-rate'],
    [{ source: { ...base.source, container: 'matroska,webm' } }, 'unsupported-source-container'],
    [{ source: { ...base.source, codec: 'vp9' } }, 'unsupported-source-codec'],
    [{ source: { ...base.source, sampleAspectRatio: 2 } }, 'non-square-source-sar'],
    [{ source: { ...base.source, fieldOrder: 'bt' } }, 'interlaced-source'],
    [{ source: { ...base.source, firstPts: 1 } }, 'nonzero-source-start'],
    [{ source: { ...base.source, uniquePts: false } }, 'source-frame-collision'],
    [{ prior: null }, 'manifest-missing'], [{ prior: { ...base.prior!, shaMatches: false } }, 'prior-export-sha-mismatch'],
    [{ prior: { ...base.prior!, firstPts: 1 } }, 'nonzero-prior-start'],
    [{ prior: { ...base.prior!, sourceFrameCount: 287 } }, 'source-frame-count-mismatch'],
    [{ dirtyRuns: [] }, 'no-dirty-segments'], [{ dirtyFrameRatio: 0.651 }, 'dirty-frame-ratio-exceeded'],
  ];
  for (const [override, reason] of cases) assert.deepEqual(evaluateSmartRenderEligibility({ ...base, ...override }), { eligible: false, reason });
});

test('IDR inspection reads file offsets, respects NAL lengths, and rejects H.264 non-IDRs and HEVC CRA', async () => {
  const avc = Buffer.from([1, 100, 0, 31, 0xfd]);
  const hevc = Buffer.alloc(22);
  hevc[0] = 1;
  hevc[21] = 0xff;
  const idrAvc = Buffer.from([0, 2, 0x06, 0x00, 0, 2, 0x65, 0x88]);
  const packetHevc = (type: number) => Buffer.from([0, 0, 0, 2, type << 1, 1]);
  assert.equal(parseNalLengthSize('h264', avc.toString('hex')), 2);
  assert.equal(parseNalLengthSize('h264', '\n00000000: 0164 001f fd                             .d...\n'), 2);
  assert.equal(parseNalLengthSize('hevc', hevc.toString('hex')), 4);
  hevc[21] = 0xfe;
  assert.equal(parseNalLengthSize('hevc', hevc.toString('hex')), 3);
  hevc[21] = 0xff;
  assert.equal(parseNalLengthSize('h264', '0000000167'), 4);
  assert.equal(isPacketIdrNal('h264', avc, idrAvc), true);
  assert.equal(isPacketIdrNal('h264', avc, Buffer.from([0, 2, 0x61, 0])), false);
  assert.equal(isPacketIdrNal('h264', avc, idrAvc.subarray(0, -1)), false);
  assert.equal(isPacketIdrNal('hevc', hevc, packetHevc(19)), true);
  assert.equal(isPacketIdrNal('hevc', hevc, packetHevc(20)), true);
  assert.equal(isPacketIdrNal('hevc', hevc, packetHevc(21)), false);
  const file = path.join(root, 'packet.bin');
  await fs.writeFile(file, Buffer.concat([Buffer.from('prefix'), idrAvc]));
  assert.equal(await inspectPacketIdrAt(file, 6, idrAvc.length, 'h264', 2), true);
  assert.equal(await inspectPacketIdrAt(file, 6, idrAvc.length + 1, 'h264', 2), false);
});

function ffmpeg(args: string[]) {
  try {
    return execFileSync(config.ffmpegPath, ['-v', 'error', '-nostdin', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    assert.fail(`Fixture FFmpeg exited with status ${(error as NodeJS.ErrnoException & { status?: number }).status ?? 'unavailable'}`);
  }
}

const nativeAvailable = process.platform === 'win32' && spawnSync(config.ffmpegPath, ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0
  && spawnSync(config.ffprobePath, ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;

function canEncode(encoder: string) {
  return spawnSync(config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24', '-frames:v', '2',
    '-c:v', encoder, '-f', 'null', '-'], { windowsHide: true, stdio: 'ignore' }).status === 0;
}

interface TestPacket { pts: number; dts: number; size: string; flags: string; data_hash: string }

function videoPackets(file: string): TestPacket[] {
  return JSON.parse(execFileSync(config.ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-show_packets',
    '-show_entries', 'packet=pts,dts,size,flags,data_hash', '-show_data_hash', 'sha256', '-of', 'json', file],
  { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 })).packets;
}

function audioHash(file: string) {
  return ffmpeg(['-i', file, '-map', '0:a', '-c:a', 'copy', '-f', 'streamhash', '-']).toString();
}

const sourcePath = path.join(root, 'source.mp4');
const initialAss = ass(cue('00:00.50', '00:02.00', 'first'), cue('00:14.00', '00:15.00', 'mid-edit'),
  cue('00:19.00', '00:19.50', 'move me'), cue('00:25.00', '00:26.00', 'delete me'), cue('00:58.00', '00:59.00', 'last'));
const editedAss = initialAss.replace('mid-edit', 'mid-replaced').replaceAll('00:19.', '00:21.')
  .replace(`${cue('00:25.00', '00:26.00', 'delete me')}\n`, '');

if (nativeAvailable) {
  await fs.mkdir(config.exportDir, { recursive: true });
  ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=60', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=60',
    '-vf', "negate=enable='between(t,10,19)+between(t,39,49)',setsar=1", '-c:v', 'libx264', '-preset', 'veryfast',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', sourcePath]);
}

async function coldFixture(encoder: string) {
  const workDir = await fs.mkdtemp(path.join(root, `${encoder}-`));
  const fonts = path.join(workDir, 'fonts');
  await fs.mkdir(fonts);
  const assPath = path.join(workDir, 'captions.ass');
  await fs.writeFile(assPath, initialAss);
  const coldVfChain = `scale=160:96:flags=lanczos,setsar=1,${buildAssCaptionFilter(assPath, fonts)}`;
  const encoderArgs = ['-c:v', encoder, '-pix_fmt', 'yuv420p', ...(encoder === 'libx264'
    ? ['-preset', 'medium', '-crf', '21'] : ['-b:v', '1M', '-maxrate', '1.5M', '-bufsize', '2M']),
  ...(encoder === 'hevc_nvenc' ? ['-tag:v', 'hvc1'] : [])];
  const colorArgs = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];
  const exportFilename = `វីដេអូ ${encoder}'s prior.mp4`;
  const coldPath = path.join(config.exportDir, exportFilename);
  const audioArgs = ['-c:a', 'copy'];
  const metadataArgs = ['-map_metadata', '0', '-metadata:s:v:0', 'rotate=0', '-movflags', '+faststart'];
  ffmpeg(['-y', '-copyts', '-i', sourcePath, '-map', '0:v:0', '-map', '0:a?', '-vf', coldVfChain, ...encoderArgs,
    ...buildSmartRenderGridArgs(60_000), ...audioArgs, ...colorArgs, ...metadataArgs, '-fps_mode', 'vfr', coldPath]);
  await fs.utimes(coldPath, 1_800_000_000, 1_800_000_000);
  const identityHash = computeSmartRenderIdentity({
    ffmpegPath: config.ffmpegPath, ffmpegVersion: await readSmartRenderFfmpegVersion(), decodeMode: 'cpu',
    sourceMedia: { filename: 'source.mp4', originalName: 'source.mp4', size: (await fs.stat(sourcePath)).size },
    renderArgs: { width: 160, height: 96, videoFilters: ['scale=160:96:flags=lanczos', 'setsar=1', 'ass=<ASS>:fontsdir=<FONTS>'],
      fontDirectorySha256: await hashSmartRenderFontDirectory(fonts), encoderArgs, colorArgs, audioArgs, fpsMode: 'vfr', metadataArgs },
  });
  const record = { projectId: `${encoder}-project`, identityHash, sourcePath, exportFilename, assDocument: initialAss };
  const manifest = await recordSmartRenderManifest(record);
  assert.ok(manifest, `${encoder} grid manifest`);
  assert.equal(manifest.segments.length, 15);
  const input: SmartReExportInput = {
    ...record, workDir, partialPath: path.join(workDir, 'partial.mp4'), durationMs: 60_000,
    settings: { frameRate: 'source' }, encoder, decodeMode: 'cpu', coldVfChain, encoderArgs, colorArgs,
  };
  return { assPath, coldPath, input, record, manifest };
}

function assertSplice(coldPath: string, partialPath: string, manifest: SmartRenderManifest, newAss: string) {
  const before = videoPackets(coldPath).sort((a, b) => a.pts - b.pts);
  const output = videoPackets(partialPath);
  assert.ok(output.every((packet, i) => i === 0 || packet.dts > output[i - 1].dts));
  const after = output.slice().sort((a, b) => a.pts - b.pts);
  assert.deepEqual(after.map((p) => p.pts), before.map((p) => p.pts));
  const signatures = computeSegmentSignatures(newAss, manifest.segments.map(({ startPts }) => startPts / manifest.video.timescale));
  let dirtyChanged = 0;
  for (const [index, segment] of manifest.segments.entries()) {
    const unchanged = signatures[index] === segment.sig;
    const end = manifest.segments[index + 1]?.frameIndex ?? before.length;
    for (let frame = segment.frameIndex; frame < end; frame += 1) {
      if (unchanged) assert.deepEqual(after[frame], before[frame]);
      else if (after[frame].data_hash !== before[frame].data_hash) dirtyChanged += 1;
    }
  }
  assert.ok(dirtyChanged > 0);
  assert.match(audioHash(coldPath), /SHA256/);
  assert.equal(audioHash(partialPath), audioHash(coldPath));
}

for (const encoder of ['libx264', 'h264_nvenc', 'hevc_nvenc']) {
  test(`native 60 s ${encoder} grid, interior and edge splices preserve unchanged video and AAC bytes`,
    { skip: nativeAvailable ? false : 'Windows FFmpeg and ffprobe are required' }, async (t) => {
      if (encoder !== 'libx264' && !canEncode(encoder)) return t.skip(`${encoder} cannot encode on this host`);
      const { assPath, coldPath, input, record, manifest } = await coldFixture(encoder);
      assert.deepEqual(await trySmartReExport(input), { used: false, reason: 'no-dirty-segments' });
      const edgeEdit = initialAss.replace(',,first', ',,first updated').replace(',,last', ',,last updated');
      for (const newAss of [editedAss, edgeEdit]) {
        await fs.writeFile(assPath, newAss);
        assert.deepEqual(await trySmartReExport({ ...input, assDocument: newAss }), { used: true });
        assertSplice(coldPath, input.partialPath, manifest, newAss);
        assert.ok(!(await fs.readdir(input.workDir)).some((name) => name.startsWith('smart-splice-')));
        await fs.rm(input.partialPath);
      }
      const fewerFrames = path.join(input.workDir, 'fewer-frames.mp4');
      ffmpeg(['-i', sourcePath, '-map', '0:v:0', '-c', 'copy', '-t', '59.5', fewerFrames]);
      const state = { ...input, assDocument: editedAss };
      assert.deepEqual(await trySmartReExport({ ...state, sourcePath: fewerFrames }), { used: false, reason: 'source-frame-count-mismatch' });
      await assert.rejects(trySmartReExport({ ...state, shouldCancel: () => true }), /Video export cancelled/);
      if (encoder === 'libx264') {
        await fs.writeFile(assPath, editedAss);
        await fs.writeFile(input.partialPath, 'partial output to discard');
        assert.deepEqual(await trySmartReExport({ ...state, coldVfChain: 'missing_smart_render_filter' }),
          { used: false, reason: 'dirty-run-encode-failed' });
        assert.ok(!(await fs.readdir(input.workDir)).some((name) => name.startsWith('smart-splice-')));
        await assert.rejects(fs.stat(input.partialPath), { code: 'ENOENT' });

        // The dirty encode has succeeded by the time the remux fails. A cold
        // retry can now reuse the same outer directory without retained slices.
        assert.deepEqual(await trySmartReExport({ ...state, partialPath: path.join(input.workDir, 'missing', 'partial.mp4') }),
          { used: false, reason: 'splice-remux-failed' });
        assert.ok(!(await fs.readdir(input.workDir)).some((name) => name.startsWith('smart-splice-')));
        assert.ok((await fs.stat(assPath)).isFile());

        const workDir = await fs.mkdtemp(path.join(root, 'cancel-run-'));
        await assert.rejects(trySmartReExport({ ...state, workDir, shouldCancel: () =>
          readdirSync(workDir, { recursive: true }).some((name) => path.basename(String(name)) === 'run-3-7.mp4') }),
          /Video export cancelled/);
        assert.deepEqual(await fs.readdir(workDir), []);
        await assert.rejects(fs.stat(input.partialPath), { code: 'ENOENT' });
      }

      const file = await fs.open(coldPath, 'r+');
      try {
        const byte = Buffer.alloc(1);
        const offset = manifest.export.sizeBytes - 5;
        await file.read(byte, 0, 1, offset);
        byte[0] ^= 1;
        await file.write(byte, 0, 1, offset);
      } finally {
        await file.close();
      }
      await fs.utimes(coldPath, 1_800_000_000, 1_800_000_000);
      assert.equal((await fs.stat(coldPath)).mtimeMs, manifest.export.mtimeMs);
      assert.deepEqual(await trySmartReExport(state), { used: false, reason: 'prior-export-sha-mismatch' });
      await assert.rejects(fs.stat(input.partialPath), { code: 'ENOENT' });
      assert.equal((await fs.stat(path.join(config.exportDir, record.exportFilename))).size, manifest.export.sizeBytes);
    });
}

test('native smart splice supports a Windows work directory longer than MAX_PATH',
  { skip: process.platform !== 'win32' && 'Windows MAX_PATH regression' }, async () => {
    const { assPath, coldPath, input, manifest } = await coldFixture('libx264');
    const workDir = path.join(root, "creator's export".padEnd(130, 'x'), 'job'.padEnd(130, 'y'));
    assert.ok(workDir.length > 260);
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(assPath, editedAss);
    const partialPath = path.join(workDir, 'partial.mp4');
    assert.deepEqual(await trySmartReExport({ ...input, workDir, partialPath, assDocument: editedAss }), { used: true });
    assertSplice(coldPath, partialPath, manifest, editedAss);
    assert.deepEqual(await fs.readdir(workDir), ['partial.mp4']);
  });

test('native manifest writes are atomic, bounded to three, and fail open on inaccessible cache',
  { skip: nativeAvailable ? false : 'Windows FFmpeg and ffprobe are required' }, async () => {
    // This fixture is created after the splice tests, which deliberately tamper with theirs.
    const { coldPath, record } = await coldFixture('libx264');
    const projectId = 'pruning-project';
    const directory = path.join(config.cacheDir, projectId, 'smart-render');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'unrelated.json'), '{"leave":"intact"}');
    const results = await Promise.all(Array.from({ length: 5 }, () => recordSmartRenderManifest({ ...record, projectId })));
    assert.ok(results.every(Boolean));
    const files = await fs.readdir(directory);
    assert.equal(files.length, 4);
    assert.ok(files.every((name) => name.endsWith('.json')));
    const retained = await Promise.all(files.filter((name) => name !== 'unrelated.json')
      .map(async (name) => JSON.parse(await fs.readFile(path.join(directory, name), 'utf8')).createdAt as string));
    assert.deepEqual(retained.sort(), results.map((entry) => entry!.createdAt).sort().slice(-3));
    const matched = await findMatchingSmartRenderManifest(projectId, record.identityHash);
    assert.ok(matched.manifest);
    assert.equal(matched.exportPath, coldPath);
    const blockedProject = 'blocked-project';
    await fs.writeFile(path.join(config.cacheDir, blockedProject), 'cache parent is a file');
    assert.equal(await recordSmartRenderManifest({ ...record, projectId: blockedProject }), null);
    assert.equal((await fs.stat(coldPath)).isFile(), true);
  });

after(() => fs.rm(root, { recursive: true, force: true }));
