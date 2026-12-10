import childProcess, { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildCaptionWordTiming, normalizeCaptionAppearance, type CaptionAppearance, type CaptionMotionPreset,
  type CaptionProject, type CaptionSegment,
} from '@kcs/shared';
import { isolatedEnvironment, prepareOwnedStateRoot, requireHarnessConfig, verifyOwnedStateRoot } from './harness-config.mjs';
import type { findRiseOverflowFixture } from '../helpers/rise-overflow-fixture.mjs';

export const harness = requireHarnessConfig();
export const presets = ['none', 'fade', 'rise', 'soft-pop'] as const;
const words = ['សួស្តី', 'ខ្មែរ', 'កម្ពុជា', 'ថ្ងៃនេះ'];
const durationMs = 640;
export const firstCueMs = 400;
export const motionDurationMs = 160;
export const spanEndMs = firstCueMs + 12 * durationMs;
const videoDurationSeconds = 9;
export const observedApiEntry = fileURLToPath(import.meta.url);

type OverflowSearch = {
  project: Pick<CaptionProject, 'id' | 'media'>;
  appearance: CaptionAppearance;
  cue: CaptionSegment;
};
type OverflowFixture = Awaited<ReturnType<typeof findRiseOverflowFixture>>;
const runFixtureSearch = promisify(execFile);
const isEntry = process.argv[1] && path.resolve(process.argv[1]) === observedApiEntry;

if (process.send && isEntry) {
  // The stream renderer is the only FFmpeg path that flushes PNG packets to
  // image2pipe. Layout validation may run a native probe even on a paint hit.
  const spawn = childProcess.spawn;
  let streamedRenders = 0;
  childProcess.spawn = ((file: string, args: string[], options: childProcess.SpawnOptions) => {
    if (Array.isArray(args) && args.includes('image2pipe') && args.includes('-flush_packets')) streamedRenders++;
    return Reflect.apply(spawn, childProcess, [file, args, options]);
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();
  process.on('message', (message) => {
    if (message === 'motion-preview-raster-count') process.send?.({ streamedRenders });
  });
  await import('./owned-api-child.mjs');
} else if (isEntry && process.argv[2]) {
  verifyOwnedStateRoot(process.env.STHANG_STUDIO_STATE_ROOT || '', harness);
  const { project, appearance, cue }: OverflowSearch = JSON.parse(process.argv[2]);
  const { probeCaptionPreviewCapabilities } = await import('../../apps/server/src/services/video-export.js');
  const { findRiseOverflowFixture } = await import('../helpers/rise-overflow-fixture.mjs');
  const capabilities = await probeCaptionPreviewCapabilities(project, appearance);
  const fixture = await findRiseOverflowFixture(appearance, cue, capabilities);
  process.stdout.write(JSON.stringify(fixture));
}

export function motionCaptions(): CaptionSegment[] {
  return Array.from({ length: 12 }, (_, index) => {
    const startMs = firstCueMs + index * durationMs - (index === 6 ? 120 : 0);
    const cue: CaptionSegment = {
      id: `motion-${index + 1}`, text: words.join(' '), startMs, endMs: startMs + durationMs,
      timingSource: 'stt', timingQuality: 'low',
    };
    cue.wordTiming = buildCaptionWordTiming(cue, words.map((word, wordIndex) => ({
      id: `${cue.id}-${wordIndex}`, text: word, spaceBefore: wordIndex > 0, timingSource: 'stt',
      startMs: startMs + wordIndex * motionDurationMs, endMs: startMs + (wordIndex + 1) * motionDurationMs,
    })));
    if (!cue.wordTiming) throw new Error('The synthetic Khmer words must have usable timing.');
    return cue;
  });
}

export function fixtureProject(id: string, preset: CaptionMotionPreset, size: number): CaptionProject {
  const captions = motionCaptions();
  const date = '2026-01-01T00:00:00.000Z';
  return {
    id, title: `Motion playback ${id}`, createdAt: date, updatedAt: date, mode: 'phrase',
    media: { filename: 'motion-portrait.mp4', originalName: 'motion-portrait.mp4',
      mimeType: 'video/mp4', url: '/media/motion-portrait.mp4', size },
    captionAppearance: normalizeCaptionAppearance({
      fontFamily: process.platform === 'win32' ? 'Leelawadee UI' : 'Noto Sans Khmer',
      motionPreset: preset, motionDurationMs, highlightMode: 'word', highlightColor: '#FF0000',
    }),
    captions,
    transcript: { language: 'km', fullText: captions.map((cue) => cue.text).join(' '), segments: structuredClone(captions) },
  };
}

export async function prepareMotionFixture(extraProjects?: (size: number) => CaptionProject[]) {
  const root = await prepareOwnedStateRoot(harness, 'motion-playback-');
  const uploads = path.join(root, 'uploads');
  const projects = path.join(root, 'data', 'projects');
  await Promise.all([fs.mkdir(uploads, { recursive: true }), fs.mkdir(projects, { recursive: true })]);
  const media = path.join(uploads, 'motion-portrait.mp4');
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=0x204060:s=1080x1920:r=30:d=${videoDurationSeconds}`,
    '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-movflags', '+faststart', media,
  ], { timeout: 30_000, windowsHide: true });
  const { size } = await fs.stat(media);
  const fixtureProjects = presets.map((preset) => fixtureProject(preset, preset, size));
  const review = fixtureProject('review', 'rise', size);
  review.captions = [{ ...review.captions[0], endMs: 2500 }];
  review.transcript!.segments = structuredClone(review.captions);
  review.transcript!.fullText = review.captions[0].text;
  const popReview = { ...structuredClone(review), id: 'review-pop', title: 'Motion playback review-pop',
    captionAppearance: { ...review.captionAppearance!, motionPreset: 'soft-pop' as const } };
  const cache = { ...structuredClone(review), id: 'cache', title: 'Motion playback cache',
    captionAppearance: { ...review.captionAppearance!, motionPreset: 'fade' as const } };
  const longReplay = fixtureProject('long-replay', 'fade', size);
  const tokens = Array.from({ length: 30 }, () => 'a');
  const cue: CaptionSegment = { id: 'long', text: tokens.join(' '), startMs: firstCueMs, endMs: firstCueMs + tokens.length * 160 };
  cue.wordTiming = buildCaptionWordTiming(cue, tokens.map((text, index) => ({
    id: `long-${index}`, text, spaceBefore: index > 0, timingSource: 'stt',
    startMs: cue.startMs + index * 160, endMs: cue.startMs + (index + 1) * 160,
  })));
  if (!cue.wordTiming) throw new Error('The long Replay cue must have usable timing.');
  longReplay.captions = [cue];
  longReplay.transcript!.segments = structuredClone(longReplay.captions);
  longReplay.transcript!.fullText = cue.text;
  fixtureProjects.push(review, popReview, cache, longReplay);
  // Match the native renderer regression's smaller portrait canvas. Combining
  // marks extend beyond the line box during Rise. Their depth is font-specific.
  const overflowMedia = 'motion-overflow.mp4';
  const overflowPath = path.join(uploads, overflowMedia);
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', media, '-vf', 'scale=360:640',
    '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-movflags', '+faststart', overflowPath,
  ], { timeout: 30_000, windowsHide: true });
  const overflowSize = (await fs.stat(overflowPath)).size;
  // Word highlighting caps the cache at every resolution. Use the small
  // source here so this regression tests capacity, not native render speed.
  longReplay.media = { ...longReplay.media, filename: overflowMedia, originalName: overflowMedia,
    size: overflowSize, url: `/media/${overflowMedia}` };
  const overflowSource = {
    id: 'overflow-rise',
    media: { ...review.media, filename: overflowMedia, originalName: overflowMedia, size: overflowSize, url: `/media/${overflowMedia}` },
  };
  const search: OverflowSearch = {
    project: overflowSource,
    appearance: normalizeCaptionAppearance({ ...review.captionAppearance, bold: false, fontSize1080: 88,
      outlineWidth1080: 0, shadowWidth1080: 0, highlightMode: 'off' }),
    cue: { id: 'overflow', text: 'g', startMs: firstCueMs, endMs: 3500 },
  };
  // Probe the synthetic media in a fresh process with the owned API's state,
  // FFmpeg and font environment before either overflow project is published.
  const { stdout } = await runFixtureSearch(process.execPath, [
    '--import', 'tsx', observedApiEntry, JSON.stringify(search),
  ], {
    env: { ...isolatedEnvironment(harness, root), DOTENV_CONFIG_QUIET: 'true' },
    timeout: 60_000, windowsHide: true,
  });
  const overflow: OverflowFixture = JSON.parse(stdout);
  for (const motionPreset of ['rise', 'fade'] as const) {
    const id = `overflow-${motionPreset}`;
    const project = { ...structuredClone(review), id, title: `Motion playback ${id}`,
      media: overflowSource.media,
      captionAppearance: { ...overflow.appearance, motionPreset },
      captions: structuredClone(overflow.captions),
    };
    project.transcript!.segments = structuredClone(project.captions);
    project.transcript!.fullText = project.captions[0].text;
    fixtureProjects.push(project);
  }
  fixtureProjects.push(...(extraProjects?.(size) ?? []));
  await Promise.all([
    ...fixtureProjects.map((project) => fs.writeFile(path.join(projects, `${project.id}.json`), JSON.stringify(project))),
    fs.writeFile(path.join(projects, 'order.json'), JSON.stringify(fixtureProjects.map((project) => project.id))),
    fs.writeFile(path.join(projects, '.per-project-v1'), 'fixture\n'),
  ]);
  return { root, projects: fixtureProjects };
}
