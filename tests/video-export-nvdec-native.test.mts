import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { beforeEach } from 'node:test';
import {
  disableNvdecForSession,
  hwDecodeInputArgs,
  isNvdecDisabled,
  nvdecCpuFilterPrefix,
  resetNvdecSessionState,
  runWithNvdecFallback,
  shouldUseNvdecDecode,
} from '../apps/server/src/services/video-export-hw.js';

beforeEach(resetNvdecSessionState);

test('NVDEC eligibility requires an NVENC encoder and an H.264 or HEVC source', () => {
  const nvenc = ['h264_nvenc', 'hevc_nvenc'];
  const supportedCodecs = ['h264', 'HEVC', 'H264', 'hevc'];
  const encoders = [...nvenc, 'libx264', 'libx265', 'h264_qsv', 'hevc_qsv', 'h264_amf', 'hevc_amf',
    'h264_videotoolbox', 'hevc_videotoolbox'];
  for (const encoder of encoders) {
    for (const videoCodec of [...supportedCodecs, 'mpeg4', 'vp9', 'av1', 'unknown']) {
      assert.equal(shouldUseNvdecDecode({ encoder }, { videoCodec }),
        nvenc.includes(encoder) && supportedCodecs.includes(videoCodec), `${encoder} with ${videoCodec}`);
    }
  }
  disableNvdecForSession();
  for (const encoder of nvenc) {
    for (const videoCodec of supportedCodecs) {
      assert.equal(shouldUseNvdecDecode({ encoder }, { videoCodec }), false);
    }
  }
  resetNvdecSessionState();
  assert.equal(shouldUseNvdecDecode({ encoder: 'h264_nvenc' }, { videoCodec: 'h264' }), true);
});

test('NVDEC input arguments leave output format and device selection to FFmpeg', () => {
  assert.deepEqual(hwDecodeInputArgs(true), ['-hwaccel', 'cuda']);
  assert.deepEqual(hwDecodeInputArgs(false), []);
});

test('NVDEC normalizes planar 10-bit sources before CPU scaling only on the CUDA path', () => {
  assert.deepEqual(nvdecCpuFilterPrefix(true, { pixelFormat: 'yuv420p10le' }), ['format=yuv420p10le']);
  assert.deepEqual(nvdecCpuFilterPrefix(false, { pixelFormat: 'yuv420p10le' }), []);
  assert.deepEqual(nvdecCpuFilterPrefix(true, { pixelFormat: 'yuv420p' }), []);
  assert.deepEqual(nvdecCpuFilterPrefix(true, { pixelFormat: 'yuv422p' }), []);
});

for (const useNvdec of [false, true]) {
  test(`Successful decode attempts run once and keep NVDEC enabled (useNvdec=${useNvdec})`, async () => {
    const attempts: boolean[] = [];
    const result = await runWithNvdecFallback({
      useNvdec,
      isCancelled: () => false,
      attempt: async (decode) => {
        attempts.push(decode);
        return 42;
      },
    });
    assert.equal(result, 42);
    assert.deepEqual(attempts, [useNvdec]);
    assert.equal(isNvdecDisabled(), false);
  });
}

test('A successful CPU decode retry disables NVDEC for the session', async () => {
  const attempts: boolean[] = [];
  const result = await runWithNvdecFallback({
    useNvdec: true,
    isCancelled: () => false,
    attempt: async (decode) => {
      attempts.push(decode);
      if (decode) throw new Error('NVDEC failed');
      assert.equal(isNvdecDisabled(), false);
      return 'CPU decode result';
    },
  });
  assert.equal(result, 'CPU decode result');
  assert.deepEqual(attempts, [true, false]);
  assert.equal(isNvdecDisabled(), true);
});

test('Two failed attempts surface the retry error and keep NVDEC enabled', async () => {
  const failure = new Error('CPU decode retry failed');
  const attempts: boolean[] = [];
  await assert.rejects(runWithNvdecFallback({
    useNvdec: true,
    isCancelled: () => false,
    attempt: async (decode) => {
      attempts.push(decode);
      throw decode ? new Error('NVDEC failed') : failure;
    },
  }), (error) => error === failure);
  assert.deepEqual(attempts, [true, false]);
  assert.equal(isNvdecDisabled(), false);
});

test('Cancellation during an NVDEC attempt surfaces the original error without retrying', async () => {
  const cancellation = new Error('Export cancelled');
  const attempts: boolean[] = [];
  let cancelled = false;
  await assert.rejects(runWithNvdecFallback({
    useNvdec: true,
    isCancelled: () => cancelled,
    attempt: async (decode) => {
      attempts.push(decode);
      cancelled = true;
      throw cancellation;
    },
  }), (error) => error === cancellation);
  assert.deepEqual(attempts, [true]);
  assert.equal(isNvdecDisabled(), false);
});

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const frameCount = 8;
const captionFilter = 'scale=1920:1080:flags=lanczos,setsar=1,ass=filename=captions.ass:shaping=complex:alpha=1';
const nvencArgs = ['-c:v', 'h264_nvenc', '-pix_fmt', 'yuv420p', '-fps_mode', 'vfr', '-movflags', '+faststart'];

function nativeCommand(binary: string, args: string[], cwd: string, env = process.env) {
  return spawnSync(binary, args, { cwd, env, encoding: 'utf8', timeout: 45_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
}

function assertNativeSuccess(result: ReturnType<typeof nativeCommand>, operation: string) {
  assert.ok(!result.error, `${operation}: FFmpeg/ffprobe could not finish`);
  assert.equal(result.status, 0, `${operation}: nonzero native exit status`);
}

function assertMp4(root: string, output: string) {
  const result = nativeCommand(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=codec_name,width,height,nb_read_frames:format=format_name', '-of', 'json', output], root);
  assertNativeSuccess(result, 'Decode and inspect the NVENC MP4');
  assert.equal(result.stderr, '', 'NVENC output decodes without errors');
  const { streams, format } = JSON.parse(result.stdout);
  assert.ok(format.format_name.split(',').includes('mp4'));
  assert.deepEqual(streams, [{ codec_name: 'h264', width: 1920, height: 1080, nb_read_frames: String(frameCount) }]);
}

const sources = [
  { name: 'H.264 High 1080p', size: '1920x1080', file: 'high.mp4', codec: 'libx264', profile: 'high', pixelFormat: 'yuv420p' },
  { name: 'H.264 4K', size: '3840x2160', file: '4k.mp4', codec: 'libx264', profile: 'high', pixelFormat: 'yuv420p' },
  { name: 'HEVC Main10 1080p', size: '1920x1080', file: 'main10.mp4', codec: 'libx265', profile: 'main10', pixelFormat: 'yuv420p10le' },
  { name: 'HEVC Main10 4K', size: '3840x2160', file: 'main10-4k.mp4', codec: 'libx265', profile: 'main10', pixelFormat: 'yuv420p10le' },
  { name: 'H.264 4:2:2', size: '1920x1080', file: '422.mp4', codec: 'libx264', profile: 'high422', pixelFormat: 'yuv422p' },
];

const captionsAss = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,72,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,2,2,10,10,48,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:00.40,Default,,0,0,0,,Captioned video 123
`;

test('Native NVDEC pre-encode parity and same-encoder recovery', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-nvdec-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const probe = nativeCommand(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=s=256x256:r=24', '-frames:v', '2', '-c:v', 'h264_nvenc', '-f', 'null', '-'], root);
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    || (probe.status !== 0 && !probe.error && !probe.signal)) {
    t.skip('h264_nvenc could not encode on this host');
    return;
  }
  assertNativeSuccess(probe, 'Probe h264_nvenc');
  await fs.writeFile(path.join(root, 'captions.ass'), captionsAss);

  for (const source of sources) {
    await t.test(`${source.name} to 1080p matches filtered frames and encodes both MP4s`, (fixtureTest) => {
      const x265Args = source.codec === 'libx265' ? ['-x265-params', 'pools=1:frame-threads=1'] : [];
      const fixture = nativeCommand(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-filter_threads', '1',
        '-f', 'lavfi', '-i', `testsrc2=size=${source.size}:rate=24`, '-frames:v', String(frameCount),
        '-c:v', source.codec, '-profile:v', source.profile, '-pix_fmt', source.pixelFormat, '-preset', 'fast',
        '-threads', '2', ...x265Args, source.file], root);
      assertNativeSuccess(fixture, `Create ${source.name} fixture`);

      const hashes = [false, true].map((useNvdec) => {
        const output = `${source.file}-${useNvdec ? 'cuda' : 'cpu'}.mp4`;
        const filters = [...nvdecCpuFilterPrefix(useNvdec, source), captionFilter, 'format=yuv420p'].join(',');
        // Hash the same filtered frames the encoder receives, before lossy encoding.
        const result = nativeCommand(ffmpeg, ['-hide_banner', '-loglevel', 'debug', '-nostdin', '-xerror',
          '-copyts', ...hwDecodeInputArgs(useNvdec), '-i', source.file, '-filter_complex_threads', '1',
          '-filter_complex', `[0:v:0]${filters},split[encode][hash]`,
          '-map', '[encode]', ...nvencArgs, output,
          '-map', '[hash]', '-c:v', 'rawvideo', '-threads', '1', '-fps_mode', 'vfr', '-f', 'framemd5', '-'], root);
        assertNativeSuccess(result, `Render ${source.name} (useNvdec=${useNvdec})`);
        assert.ok(result.stderr.includes('fontselect:'), 'libass selected a font for the caption');
        if (useNvdec) {
          // Hardware without H.264 4:2:2 decode should negotiate the software format.
          const selected = Array.from(result.stderr.matchAll(/Format (\w+) chosen by get_format/g)).at(-1)?.[1];
          if (source.pixelFormat === 'yuv422p') {
            assert.ok(selected === 'cuda' || selected === 'yuv422p', 'FFmpeg selected a supported H.264 4:2:2 decode format');
            fixtureTest.diagnostic(`H.264 4:2:2 decode used ${selected === 'cuda' ? 'CUDA' : 'FFmpeg software fallback'}`);
          } else {
            assert.equal(selected, 'cuda', 'FFmpeg selected CUDA decoding');
          }
        }
        assertMp4(root, output);
        assert.equal(result.stdout.split(/\r?\n/).filter((line) => /^0,/.test(line)).length, frameCount);
        return result.stdout;
      });
      assert.equal(hashes[1], hashes[0], 'Filtered video MD5, frame sizes, and timestamps match');
    });
  }

  await t.test('CUDA_VISIBLE_DEVICES=-1 triggers CPU decode recovery on the same NVENC encoder', async () => {
    const attempts: boolean[] = [];
    const output = 'recovered.mp4';
    let cudaDecodeFailed = false;
    const result = await runWithNvdecFallback({
      useNvdec: true,
      isCancelled: () => false,
      attempt: async (useNvdec) => {
        attempts.push(useNvdec);
        // Hide CUDA only from the fault-injected process so the retry can use NVENC.
        const env = useNvdec ? { ...process.env, CUDA_VISIBLE_DEVICES: '-1' } : process.env;
        const encode = nativeCommand(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror', '-y',
          '-copyts', ...hwDecodeInputArgs(useNvdec), '-i', sources[0].file, '-map', '0:v:0',
          '-vf', captionFilter, ...nvencArgs, output], root, env);
        if (useNvdec) {
          cudaDecodeFailed = !encode.error && encode.status !== 0
            && /No device available for decoder|Device setup failed for decoder/i.test(encode.stderr);
        }
        assertNativeSuccess(encode, `Encode on h264_nvenc (useNvdec=${useNvdec})`);
        assertMp4(root, output);
        return output;
      },
    });
    assert.equal(cudaDecodeFailed, true, 'Hiding CUDA devices caused an input decoder setup failure');
    assert.equal(result, output);
    assert.deepEqual(attempts, [true, false]);
    assert.equal(isNvdecDisabled(), true);
  });
});
