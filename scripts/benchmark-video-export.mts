import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import type { CaptionAppearance, CaptionProject, CaptionSegment, VideoExportSettings } from '../packages/shared/src/index.js';
import { normalizeCaptionAppearance } from '../packages/shared/src/caption-settings.js';

// Synthetic media generated into a temporary state root only; never committed.
interface CliOptions {
  output: string;
  runs: number;
  quick: boolean;
  mediaPath?: string;
}

function parseArgs(argv: string[]): CliOptions {
  let output = '';
  let runs = 3;
  let quick = false;
  let mediaPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--quick') quick = true;
    else if (arg === '--runs' && argv[i + 1]) runs = Math.max(1, Number(argv[++i]) || 3);
    else if (arg === '--media' && argv[i + 1]) mediaPath = path.resolve(argv[++i]);
    else if (!arg.startsWith('--') && !output) output = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!output) {
    throw new Error('Usage: npm run benchmark:video-export -- <new-output.json> [--runs 3] [--quick] [--media <path>]');
  }
  return { output, runs, quick, mediaPath };
}

const cli = parseArgs(process.argv.slice(2));
await fs.access(cli.output).then(() => {
  throw new Error('Refusing to overwrite an existing evidence file.');
}, () => {});

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sthang-video-export-bench-'));
process.env.STHANG_STUDIO_STATE_ROOT = tempRoot;

const { config } = await import('../apps/server/src/config.js');
const { runCommand } = await import('../apps/server/src/services/media.js');
const { fontCapabilities } = await import('../apps/server/src/services/caption-renderer.js');
const { invalidateCaptionOverflowCache } = await import('../apps/server/src/services/caption-overflow.js');
const { checkCaptionLayout } = await import('../apps/server/src/services/export-preflight.js');
const {
  invalidateVideoExportCapabilityCache,
  probeVideoExportCapabilities,
  renderCaptionedVideo,
} = await import('../apps/server/src/services/video-export.js');

function median(values: number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

/** Sample Node + ffmpeg/ffprobe working set every 100 ms using one persistent sampler. */
class PeakMemoryTracker {
  private peakNodeBytes = 0;
  private peakFfmpegBytes = 0;
  private peakCombinedBytes = 0;
  private latestFfmpegBytes = 0;
  private interval: ReturnType<typeof setInterval> | null = null;
  private helper: ChildProcess | null = null;

  start() {
    this.reset();
    this.interval = setInterval(() => {
      const nodeBytes = process.memoryUsage().rss;
      if (nodeBytes > this.peakNodeBytes) this.peakNodeBytes = nodeBytes;
      const combined = nodeBytes + this.latestFfmpegBytes;
      if (combined > this.peakCombinedBytes) this.peakCombinedBytes = combined;
    }, 100);
    if (process.platform === 'win32') {
      const psScript = [
        '$ErrorActionPreference = "SilentlyContinue"',
        'while ($true) {',
        '  $sum = 0L',
        '  foreach ($p in [System.Diagnostics.Process]::GetProcessesByName("ffmpeg")) { $sum += $p.WorkingSet64 }',
        '  foreach ($p in [System.Diagnostics.Process]::GetProcessesByName("ffprobe")) { $sum += $p.WorkingSet64 }',
        '  [Console]::Out.WriteLine($sum)',
        '  [Console]::Out.Flush()',
        '  Start-Sleep -Milliseconds 100',
        '}',
      ].join('\n');
      this.helper = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let buf = '';
      this.helper.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          const bytes = Number(line.trim());
          if (!Number.isFinite(bytes)) continue;
          this.latestFfmpegBytes = bytes;
          if (bytes > this.peakFfmpegBytes) this.peakFfmpegBytes = bytes;
          const combined = process.memoryUsage().rss + bytes;
          if (combined > this.peakCombinedBytes) this.peakCombinedBytes = combined;
        }
      });
    }
  }

  reset() {
    const nodeBytes = process.memoryUsage().rss;
    this.peakNodeBytes = nodeBytes;
    this.peakFfmpegBytes = 0;
    this.latestFfmpegBytes = 0;
    this.peakCombinedBytes = nodeBytes;
  }

  snapshot() {
    return {
      peakNodeMiB: round1(this.peakNodeBytes / (1024 * 1024)),
      peakFfmpegMiB: round1(this.peakFfmpegBytes / (1024 * 1024)),
      peakCombinedMiB: round1(this.peakCombinedBytes / (1024 * 1024)),
    };
  }

  stop() {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    if (this.helper) {
      this.helper.kill();
      this.helper = null;
    }
  }
}

const khmerPhrases = [
  'សួស្តីអ្នកទាំងអស់គ្នា ថ្ងៃនេះយើងសាកល្បងការនាំចេញវីដេអូ',
  'ស្ទូឌីយោផលិតអក្សររត់ភាសាខ្មែរច្បាស់លាស់និងត្រឹមត្រូវ',
  'ការរៀបចំអក្សរជើងនិងស្រៈត្រូវតែរក្សាទម្រង់ដើមជានិច្ច',
  'សូមពិនិត្យល្បឿននិងគុណភាពរូបភាពមុនពេលផ្សព្វផ្សាយ',
  'អត្ថបទខ្មែរនិង English លាយគ្នា 1080p 30fps',
  'ដំណើរការកាត់តនិងពិនិត្យសំឡេងដោយស្វ័យប្រវត្តិ',
];

function buildKhmerCaptions(count: number, totalDurationMs: number): CaptionSegment[] {
  const slotMs = Math.max(60, Math.floor((totalDurationMs - 200) / Math.max(1, count)));
  const durationMs = Math.max(50, Math.min(slotMs - 10, 1400));
  return Array.from({ length: count }, (_, index) => {
    const startMs = Math.min(totalDurationMs - 120, 100 + index * slotMs);
    const endMs = Math.min(totalDurationMs - 40, startMs + durationMs);
    return {
      id: `cue-${index + 1}`,
      startMs,
      endMs: Math.max(startMs + 40, endMs),
      text: `${khmerPhrases[index % khmerPhrases.length]} #${index + 1}`,
    };
  });
}

async function generateSyntheticSource(filename: string, ffmpegArgs: string[]): Promise<{ filename: string; size: number }> {
  await fs.mkdir(config.uploadDir, { recursive: true });
  const target = path.join(config.uploadDir, filename);
  await runCommand(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...ffmpegArgs, target], `Generate ${filename}`, 180_000);
  const stat = await fs.stat(target);
  return { filename, size: stat.size };
}

function makeProject(id: string, media: { filename: string; size: number }, captions: CaptionSegment[], appearance: CaptionAppearance): CaptionProject {
  return {
    id,
    title: `Benchmark ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    media: {
      filename: media.filename,
      originalName: media.filename,
      size: media.size,
      mimeType: 'video/mp4',
      url: `/media/${media.filename}`,
    },
    captions,
    transcript: null,
    mode: 'phrase',
    captionAppearance: appearance,
  };
}

interface RunRecord {
  totalMs: number;
  stageMs: Record<string, number>;
  encoder: string;
  sizeBytes: number;
  width: number;
  height: number;
  memory: { peakNodeMiB: number; peakFfmpegMiB: number; peakCombinedMiB: number };
}

async function runScenario(
  name: string,
  project: CaptionProject,
  settings: Partial<VideoExportSettings>,
  runs: number,
  memory: PeakMemoryTracker,
  options: { coldFirstRun?: boolean; measurePreflight?: boolean } = {},
) {
  let preflightColdMs: number | undefined;
  let preflightWarmMs: number | undefined;

  if (options.measurePreflight) {
    invalidateCaptionOverflowCache(project.id);
    const caps = await probeVideoExportCapabilities(project);
    const t0 = performance.now();
    const coldCheck = await checkCaptionLayout(
      {
        captions: project.captions,
        appearance: project.captionAppearance!,
        resolution: settings.resolution || 'source',
        expectedMedia: { filename: project.media.filename, size: project.media.size },
      },
      caps,
      project.id,
    );
    preflightColdMs = round1(performance.now() - t0);
    assert.equal(coldCheck.status, 'passed', `${name} cold preflight failed: ${JSON.stringify(coldCheck.issues)}`);

    const t1 = performance.now();
    const warmCheck = await checkCaptionLayout(
      {
        captions: project.captions,
        appearance: project.captionAppearance!,
        resolution: settings.resolution || 'source',
        expectedMedia: { filename: project.media.filename, size: project.media.size },
      },
      caps,
      project.id,
    );
    preflightWarmMs = round1(performance.now() - t1);
    assert.equal(warmCheck.status, 'passed', `${name} warm preflight failed`);
  }

  const samples: RunRecord[] = [];
  for (let i = 0; i < runs; i += 1) {
    if (options.coldFirstRun && i === 0) {
      invalidateCaptionOverflowCache(project.id);
    }
    const stageMs: Record<string, number> = {};
    let currentStage = 'startup';
    let stageStart = performance.now();
    const markStage = (nextStage: string) => {
      const now = performance.now();
      stageMs[currentStage] = round1((stageMs[currentStage] || 0) + (now - stageStart));
      currentStage = nextStage;
      stageStart = now;
    };

    memory.reset();
    const totalStart = performance.now();
    const result = await renderCaptionedVideo(project, project.captions, project.captionAppearance, settings, {
      onStage: markStage,
      beforePublish: async () => {
        // Exercise the real SHA-256 publication hash path without mutating jobs.json.
      },
    });
    markStage('done');
    const totalMs = round1(performance.now() - totalStart);
    const memSnap = memory.snapshot();
    // Clean up exported MP4 immediately so temp disk stays bounded across runs.
    await fs.rm(path.join(config.exportDir, result.filename), { force: true }).catch(() => {});

    samples.push({
      totalMs,
      stageMs,
      encoder: result.encoder,
      sizeBytes: result.sizeBytes,
      width: result.width,
      height: result.height,
      memory: memSnap,
    });
  }

  const stageNames = Array.from(new Set(samples.flatMap((sample) => Object.keys(sample.stageMs))));
  const medianStageMs = Object.fromEntries(
    stageNames.map((stage) => [stage, round1(median(samples.map((sample) => sample.stageMs[stage] ?? 0)))]),
  );

  return {
    name,
    runs,
    encoder: samples[samples.length - 1]?.encoder,
    outputSizeBytes: samples[samples.length - 1]?.sizeBytes,
    dimensions: `${samples[0]?.width}x${samples[0]?.height}`,
    medianTotalMs: round1(median(samples.map((s) => s.totalMs))),
    medianStageMs,
    medianPeakCombinedMiB: round1(median(samples.map((s) => s.memory.peakCombinedMiB))),
    maxPeakCombinedMiB: round1(Math.max(...samples.map((s) => s.memory.peakCombinedMiB))),
    ...(preflightColdMs !== undefined ? { preflightColdMs, preflightWarmMs } : {}),
    samples,
  };
}

const memory = new PeakMemoryTracker();
try {
  const ffmpegVersion = execFileSync(config.ffmpegPath, ['-version'], { encoding: 'utf8' }).split(/\r?\n/)[0]?.trim() || 'unknown';
  const fonts = await fontCapabilities();
  const font = fonts.find((item) => item.available);
  assert.ok(font, 'Benchmark requires at least one available reviewed Khmer font.');

  const baseAppearance = normalizeCaptionAppearance({
    fontFamily: font.name,
    bold: font.boldAvailable,
    fontSize1080: 48,
    maxWidthPct: 86,
    positionBottomPct: 14,
    motionPreset: 'none',
  });
  const riseGlowBgAppearance = normalizeCaptionAppearance({
    ...baseAppearance,
    motionPreset: 'rise',
    motionDurationMs: 200,
    glowEnabled: true,
    glowWidth1080: 6,
    glowOpacity: 0.55,
    backgroundEnabled: true,
    backgroundOpacity: 0.58,
    backgroundPadding1080: 8,
  });
  const softPopAppearance = normalizeCaptionAppearance({
    ...baseAppearance,
    motionPreset: 'soft-pop',
    motionDurationMs: 200,
  });

  const d1080 = cli.quick ? 10 : 60;
  const d4k = cli.quick ? 8 : 30;
  const dPortrait = cli.quick ? 8 : 20;
  const dSmart = cli.quick ? 24 : 60;

  console.log(`[benchmark] Generating synthetic sources in ${tempRoot} (quick=${cli.quick}, runs=${cli.runs})…`);
  const src1080 = await generateSyntheticSource('bench-1080p30.mp4', [
    '-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=30:d=${d1080}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${d1080}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '128k',
  ]);
  const src4kHevc = await generateSyntheticSource('bench-4k30-hevc.mp4', [
    '-f', 'lavfi', '-i', `testsrc2=s=3840x2160:r=30:d=${d4k}`,
    '-f', 'lavfi', '-i', `sine=frequency=520:sample_rate=48000:duration=${d4k}`,
    '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '128k',
  ]);
  const srcPortraitRot90 = await generateSyntheticSource('bench-portrait-rot90-aac-mp3.mp4', [
    '-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=30:d=${dPortrait}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${dPortrait}`,
    '-f', 'lavfi', '-i', `sine=frequency=660:sample_rate=48000:duration=${dPortrait}`,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-metadata:s:v:0', 'rotate=90',
    '-c:a:0', 'aac', '-b:a:0', '128k',
    '-c:a:1', 'libmp3lame', '-b:a:1', '128k',
  ]);

  memory.start();
  invalidateVideoExportCapabilityCache();

  const plainCount = cli.quick ? 24 : 120;
  const softPopCount = cli.quick ? 16 : 40;
  const plain120 = buildKhmerCaptions(plainCount, d1080 * 1000);
  const rise120 = buildKhmerCaptions(plainCount, d1080 * 1000);
  const softPop40 = buildKhmerCaptions(softPopCount, d1080 * 1000);
  const plain4k120 = buildKhmerCaptions(plainCount, d4k * 1000);
  const plainPortrait120 = buildKhmerCaptions(plainCount, dPortrait * 1000);

  const scenarios = [];
  const runAndLog = async (
    name: string,
    project: CaptionProject,
    settings: Partial<VideoExportSettings>,
    opts: { coldFirstRun?: boolean; measurePreflight?: boolean } = {},
  ) => {
    console.log(`[benchmark] Running ${name}…`);
    const summary = await runScenario(name, project, settings, cli.runs, memory, opts);
    console.log(`  -> encoder=${summary.encoder} medianTotalMs=${summary.medianTotalMs} peakMiB=${summary.medianPeakCombinedMiB} stages=${JSON.stringify(summary.medianStageMs)}`);
    scenarios.push(summary);
  };

  await runAndLog('1080p-plain-120-auto', makeProject('p-1080-plain-auto', src1080, plain120, baseAppearance), { resolution: 'source', encoder: 'auto' }, { coldFirstRun: true, measurePreflight: true });
  await runAndLog('1080p-plain-120-software', makeProject('p-1080-plain-sw', src1080, plain120, baseAppearance), { resolution: 'source', encoder: 'software' });
  await runAndLog('1080p-rise-glow-bg-120-auto', makeProject('p-1080-rise', src1080, rise120, riseGlowBgAppearance), { resolution: 'source', encoder: 'auto' }, { coldFirstRun: true, measurePreflight: true });
  await runAndLog('1080p-soft-pop-40-auto', makeProject('p-1080-softpop', src1080, softPop40, softPopAppearance), { resolution: 'source', encoder: 'auto' }, { coldFirstRun: true, measurePreflight: true });
  await runAndLog('4k-hevc-plain-120-auto', makeProject('p-4k-auto', src4kHevc, plain4k120, baseAppearance), { resolution: 'source', encoder: 'auto' }, { coldFirstRun: true });
  await runAndLog('4k-hevc-plain-120-software', makeProject('p-4k-sw', src4kHevc, plain4k120, baseAppearance), { resolution: 'source', encoder: 'software' });
  await runAndLog('4k-to-1080p-plain-120-auto', makeProject('p-4k-1080', src4kHevc, plain4k120, baseAppearance), { resolution: '1080p', encoder: 'auto' });
  await runAndLog('portrait-rot90-aac-mp3-auto', makeProject('p-portrait', srcPortraitRot90, plainPortrait120, baseAppearance), { resolution: 'source', encoder: 'auto' }, { coldFirstRun: true });

  // Incremental smart re-export benchmark: cold export with 4 s IDR grid, then edit 1 mid-file cue.
  const srcSmart = await generateSyntheticSource('bench-smart-1080p30.mp4', [
    '-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=30:d=${dSmart}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${dSmart}`,
    '-vf', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '128k',
  ]);
  for (const encPref of ['auto', 'software'] as const) {
    const smartCues = buildKhmerCaptions(Math.floor(dSmart / 2), dSmart * 1000);
    const editedCues = smartCues.map((cue, idx) => idx === Math.floor(smartCues.length / 2)
      ? { ...cue, text: `${cue.text} កែសម្រួល` }
      : cue);
    const smartProj = makeProject(`p-smart-${encPref}`, srcSmart, smartCues, baseAppearance);
    console.log(`[benchmark] Running 1080p-smart-reexport-${encPref} (${dSmart}s cold -> 1-cue edit)…`);
    memory.reset();
    const coldStages: Record<string, number> = {};
    let stage = 'startup';
    let stageAt = performance.now();
    const track = (bag: Record<string, number>) => (next: string) => {
      const now = performance.now();
      bag[stage] = round1((bag[stage] || 0) + (now - stageAt));
      stage = next;
      stageAt = now;
    };
    const tCold = performance.now();
    const coldRes = await renderCaptionedVideo(smartProj, smartCues, baseAppearance, { resolution: 'source', encoder: encPref }, {
      onStage: track(coldStages),
      beforePublish: async () => {},
    });
    track(coldStages)('done');
    const coldMs = round1(performance.now() - tCold);
    const coldMem = memory.snapshot();

    memory.reset();
    const incStages: Record<string, number> = {};
    stage = 'startup';
    stageAt = performance.now();
    const tInc = performance.now();
    const incRes = await renderCaptionedVideo(smartProj, editedCues, baseAppearance, { resolution: 'source', encoder: encPref }, {
      onStage: track(incStages),
      beforePublish: async () => {},
    });
    track(incStages)('done');
    const incMs = round1(performance.now() - tInc);
    const incMem = memory.snapshot();

    await fs.rm(path.join(config.exportDir, coldRes.filename), { force: true }).catch(() => {});
    await fs.rm(path.join(config.exportDir, incRes.filename), { force: true }).catch(() => {});
    console.log(`  -> encoder=${incRes.encoder} coldMs=${coldMs} (peakMiB=${coldMem.peakCombinedMiB}) -> incrementalMs=${incMs} (peakMiB=${incMem.peakCombinedMiB})`);
    scenarios.push({
      name: `1080p-smart-reexport-${encPref}`,
      runs: 1,
      encoder: incRes.encoder,
      outputSizeBytes: incRes.sizeBytes,
      dimensions: `${incRes.width}x${incRes.height}`,
      medianTotalMs: incMs,
      coldTotalMs: coldMs,
      coldStageMs: coldStages,
      medianStageMs: incStages,
      coldPeakCombinedMiB: coldMem.peakCombinedMiB,
      medianPeakCombinedMiB: incMem.peakCombinedMiB,
      maxPeakCombinedMiB: Math.max(coldMem.peakCombinedMiB, incMem.peakCombinedMiB),
      samples: [],
    });
  }

  if (cli.mediaPath) {
    const ext = path.extname(cli.mediaPath) || '.mp4';
    const customName = `custom-media${ext}`;
    await fs.copyFile(cli.mediaPath, path.join(config.uploadDir, customName));
    const stat = await fs.stat(path.join(config.uploadDir, customName));
    const customProject = makeProject('p-custom', { filename: customName, size: stat.size }, buildKhmerCaptions(30, 30_000), baseAppearance);
    await runAndLog('custom-media-auto', customProject, { resolution: 'source', encoder: 'auto' }, { coldFirstRun: true, measurePreflight: true });
  }

  const script = fileURLToPath(import.meta.url);
  const report = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model || 'unknown',
    ffmpegVersion,
    fontUsed: font.name,
    quick: cli.quick,
    runs: cli.runs,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    workingTreeStatus: execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }),
    scriptSha256: createHash('sha256').update(await fs.readFile(script)).digest('hex'),
    qualification: 'Local video-export benchmark on synthetic Khmer fixtures (plus optional external --media). Not a public performance claim.',
    scenarios,
  };
  await fs.mkdir(path.dirname(path.resolve(cli.output)), { recursive: true });
  await fs.writeFile(cli.output, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  console.log(`[benchmark] Evidence written to ${cli.output}`);
} finally {
  memory.stop();
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
