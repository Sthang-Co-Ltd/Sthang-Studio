import fs from 'node:fs/promises';
import path from 'node:path';
import { nanoid } from 'nanoid';
import { normalizeCaptionAppearance, snapCaptionLayerFrameRate } from '@kcs/shared';
import { config } from '../config.js';
import { assembleCaptionLayerMov, probeCaptionLayerJson, verifyCaptionLayerMov } from './caption-layer-mux.js';
import { planCaptionLayerTimeline } from './caption-layer-plan.js';
import { renderCaptionLayerPngs, reportCaptionLayerProgress } from './caption-layer-render.js';
import type { CaptionLayerRenderer } from './caption-layer-types.js';
import { validateCaptionOverflow } from './caption-overflow.js';
import {
  buildAssDocument, CaptionFontUnavailableError, fontCapabilities, prepareCaptionFonts, requireCaptionFont,
} from './caption-renderer.js';
import { hashExportFile } from './export-publication.js';
import { invalidateCaptionFontCache } from './font-library.js';
import { hasComplexAssFilter, parseRate, validateStyledCaptionTiming } from './video-export.js';

interface SourceVideoProbe {
  streams?: Array<{
    width?: number;
    height?: number;
    sample_aspect_ratio?: string;
    r_frame_rate?: string;
    avg_frame_rate?: string;
    duration?: string;
    duration_ts?: number;
    time_base?: string;
    tags?: { rotate?: string };
    side_data_list?: Array<{ rotation?: number }>;
  }>;
  format?: { duration?: string };
}

async function probeCaptionLayerSource(inputPath: string, signal: AbortSignal) {
  const payload = await probeCaptionLayerJson([
    '-select_streams', 'V:0', '-show_entries',
    'stream=width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate,duration,duration_ts,time_base:stream_tags=rotate:stream_side_data=rotation:format=duration',
    '-of', 'json', inputPath,
  ], AbortSignal.any([signal, AbortSignal.timeout(20_000)]), 'Caption layer source probe') as SourceVideoProbe;
  const video = payload.streams?.[0];
  if (!video?.width || !video.height) throw new Error('The source does not contain a usable video stream.');
  const sar = parseRate(video.sample_aspect_ratio?.replace(':', '/')) || 1;
  let width = Math.max(1, Math.round(video.width * sar));
  let height = video.height;
  const rotation = video.side_data_list?.find((item) => Number.isFinite(item.rotation))?.rotation ?? Number(video.tags?.rotate);
  if (Math.abs(Math.round(rotation) % 180) === 90) [width, height] = [height, width];
  const timeBase = /^(\d{1,10})\/(\d{1,10})$/.exec(video.time_base ?? '');
  const ticks = video.duration_ts ?? 0;
  let duration: { numerator: bigint; denominator: bigint } | undefined;
  if (timeBase && Number.isSafeInteger(ticks) && ticks > 0 && BigInt(timeBase[1]) > 0n && BigInt(timeBase[2]) > 0n) {
    duration = { numerator: BigInt(ticks) * BigInt(timeBase[1]), denominator: BigInt(timeBase[2]) };
  } else {
    for (const candidate of [video.duration, payload.format?.duration]) {
      const seconds = /^(\d{1,12})(?:\.(\d{1,12}))?$/.exec(candidate ?? '');
      if (!seconds) continue;
      const fraction = seconds[2] ?? '';
      const numerator = BigInt(seconds[1] + fraction);
      if (numerator > 0n) {
        duration = { numerator, denominator: 10n ** BigInt(fraction.length) };
        break;
      }
    }
  }
  if (!duration) throw new Error('Could not read the source video duration.');
  return { width, height, duration, rate: snapCaptionLayerFrameRate(parseRate(video.r_frame_rate), parseRate(video.avg_frame_rate)) };
}

export const renderCaptionLayer: CaptionLayerRenderer = async (project, captions, appearanceInput, callbacks = {}) => {
  if (!captions.some((caption) => caption.text.trim())) throw new Error('There are no captions to export as a transparent layer.');
  validateStyledCaptionTiming(captions);
  const appearance = normalizeCaptionAppearance(appearanceInput);
  const cancellation = new AbortController();
  const { signal } = cancellation;
  const checkCancellation = () => {
    if (callbacks.shouldCancel?.()) cancellation.abort(new Error('Caption layer export cancelled.'));
  };
  const operation = { signal, onProgress: callbacks.onProgress };
  const safeName = path.parse(project.media.originalName).name.replace(/[^\p{L}\p{N}_-]+/gu, '-');
  const base = Array.from(safeName).slice(0, 80).join('') || 'studio';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = nanoid(8);
  const filename = `${base}-caption-layer-${stamp}-${id}.mov`;
  const workDir = path.join(config.exportDir, '.working', `caption-layer-${id}`);
  const partialPath = path.join(workDir, 'layer.partial.mov');
  const finalPath = path.join(config.exportDir, filename);
  const timer = callbacks.shouldCancel ? setInterval(checkCancellation, 100) : undefined;
  try {
    checkCancellation();
    await reportCaptionLayerProgress(operation, 2, 'Preparing the caption layer…');
    const { width, height, duration, rate } = await probeCaptionLayerSource(path.join(config.uploadDir, project.media.filename), signal);
    if (!await hasComplexAssFilter()) throw new Error('Transparent caption layers require FFmpeg with complex subtitle shaping.');
    try {
      requireCaptionFont(await fontCapabilities(), appearance);
    } catch (error) {
      if (!(error instanceof CaptionFontUnavailableError)) throw error;
      invalidateCaptionFontCache({ system: true });
      requireCaptionFont(await fontCapabilities(), appearance);
    }

    signal.throwIfAborted();
    const fontDirectory = await prepareCaptionFonts(workDir, appearance);
    const compiledDocument = buildAssDocument(captions, appearance, width, height);
    await validateCaptionOverflow({
      captions, appearance, width, height, workDir, fontDirectory,
      signal, cacheScope: project.id, compiledDocument,
    });
    const plan = planCaptionLayerTimeline(compiledDocument, duration, rate);
    const pngDir = await renderCaptionLayerPngs({ plan, width, height, workDir, fontDirectory }, operation);
    const mov = { plan, partialPath, width, height, rate };
    const packetHashes = await assembleCaptionLayerMov({ ...mov, pngDir }, operation);
    await reportCaptionLayerProgress(operation, 95, 'Verifying the caption layer…');
    await verifyCaptionLayerMov({ ...mov, packetHashes }, operation);
    const { sha256, sizeBytes } = await hashExportFile(partialPath, callbacks.shouldCancel, signal);
    await reportCaptionLayerProgress(operation, 99, 'Finalizing the caption layer…');
    const result = {
      filename,
      url: `/exports/${encodeURIComponent(filename)}`,
      sizeBytes,
      width,
      height,
      frameRate: rate.num / rate.den,
      frameRateNum: rate.num,
      frameRateDen: rate.den,
      frameCount: plan.frameCount,
      uniqueStates: plan.uniquePaints.length,
      durationMs: Math.round(plan.frameCount * rate.den * 1000 / rate.num),
      codec: 'png' as const,
      container: 'mov' as const,
      createdAt: new Date().toISOString(),
    };
    await callbacks.beforePublish?.(result, sha256);
    checkCancellation();
    signal.throwIfAborted();
    await fs.rename(partialPath, finalPath);
    return result;
  } catch (error) {
    checkCancellation();
    signal.throwIfAborted();
    if (error instanceof Error && 'syscall' in error) throw new Error('Could not access the local caption layer export files.');
    throw error;
  } finally {
    if (timer) clearInterval(timer);
    await fs.rm(workDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
};
