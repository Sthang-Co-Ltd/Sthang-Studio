import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { nanoid } from 'nanoid';
import {
  captionRenderTime, normalizeCaptionAppearance, normalizeVideoExportSettings, resolveVideoDimensions,
  estimateVideoExportBytes, targetBitrateMbps,
  type CaptionAppearance,
  type CaptionProject,
  type CaptionSegment,
  type VideoCodec,
  type VideoExportCapabilities,
  type VideoExportEncoderCapability,
  type VideoExportResolutionOption,
  type VideoExportResult,
  type VideoExportSettings,
  type VideoExportSourceInfo,
  type VideoHdrKind,
  type VideoQualityPreset,
  type VideoResolutionPreset,
} from '@kcs/shared';
import { config } from '../config.js';
import { validateCaptionOverflow } from './caption-overflow.js';
import { runCommand } from './media.js';
import { buildAssDocument, buildAssCaptionFilter, fontCapabilities, requireCaptionFont, prepareCaptionFonts } from './caption-renderer.js';
import { invalidateCaptionFontCache, publicCaptionFonts } from './font-library.js';
import { supportsComplexAssFilterHelp } from './caption-preview.js';
import { hydrateProjectWordTimings } from './caption-word-timing.js';
import { hashExportFile } from './export-publication.js';
import { createPrerequisiteCache } from './prerequisite-cache.js';
import {
  hwDecodeInputArgs,
  nvdecCpuFilterPrefix,
  resetNvdecSessionState,
  runWithNvdecFallback,
  shouldUseNvdecDecode,
} from './video-export-hw.js';
import {
  buildSmartRenderGridArgs,
  computeSmartRenderIdentity,
  hashSmartRenderFontDirectory,
  readSmartRenderFfmpegVersion,
  recordSmartRenderManifest,
  shouldEmitSmartRenderGrid,
  trySmartReExport,
} from './smart-render.js';
export { supportsComplexAssFilterHelp };

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
  duration?: string;
  tags?: { rotate?: string };
  side_data_list?: Array<Record<string, unknown>>;
}

interface ProbePayload {
  streams?: ProbeStream[];
  format?: { duration?: string };
}

export type VideoExportPerformanceStage =
  | 'export.capabilities'
  | 'export.fonts'
  | 'export.overflow'
  | 'export.ass'
  | 'export.render'
  | 'export.render-retry'
  | 'export.verify'
  | 'export.publish';

interface RenderCallbacks {
  onProgress?: (progress: number, message: string) => Promise<void> | void;
  onStage?: (stage: VideoExportPerformanceStage) => void;
  shouldCancel?: () => boolean;
  /** Must durably record the exact verified result before the atomic rename. */
  beforePublish?: (result: VideoExportResult, sha256: string) => Promise<void>;
}

export const ENCODER_PROBE_SIZE = 256;
export const ENCODER_PROBE_FPS = 30;
export const GPU_UNAVAILABLE_RETRY_MS = 10 * 60 * 1000;

interface EncoderProbeEntry {
  available: boolean;
  probedAt: number;
}

const encoderDefinitions: ReadonlyArray<Omit<VideoExportEncoderCapability, 'available'>> = [
  { id: 'software', label: 'Software', encoder: 'libx264', codec: 'h264', hardware: false },
  { id: 'nvidia', label: 'NVIDIA GPU', encoder: 'h264_nvenc', codec: 'h264', hardware: true },
  { id: 'intel', label: 'Intel GPU', encoder: 'h264_qsv', codec: 'h264', hardware: true },
  { id: 'amd', label: 'AMD GPU', encoder: 'h264_amf', codec: 'h264', hardware: true },
  { id: 'software', label: 'Software', encoder: 'libx265', codec: 'hevc', hardware: false },
  { id: 'nvidia', label: 'NVIDIA GPU', encoder: 'hevc_nvenc', codec: 'hevc', hardware: true },
  { id: 'intel', label: 'Intel GPU', encoder: 'hevc_qsv', codec: 'hevc', hardware: true },
  { id: 'amd', label: 'AMD GPU', encoder: 'hevc_amf', codec: 'hevc', hardware: true },
];

const encoderProbeResults = new Map<string, EncoderProbeEntry>();
const encoderProbeInFlight = new Map<string, Promise<boolean>>();
const vendorProbeQueues = new Map<string, Promise<unknown>>();
const complexAssFilterCache = new Map<string, Promise<boolean>>();
const ffmpegVersionCache = new Map<string, Promise<string>>();
const capabilityCache = createPrerequisiteCache<string, VideoExportCapabilities>({ maxEntries: 32, ttlMs: 30_000 });
export interface CaptionPreviewCapabilities extends Pick<VideoExportCapabilities, 'subtitlesFilter' | 'fonts'> {
  source: Pick<VideoExportSourceInfo, 'displayWidth' | 'displayHeight' | 'rotation'> & { sampleAspectRatio?: number };
}
const previewCache = createPrerequisiteCache<string, Omit<CaptionPreviewCapabilities, 'fonts'>>({ maxEntries: 32, ttlMs: 30_000 });

/**
 * Capture the exact caption payload a render job will own. Legacy projects gain
 * deterministic word timing from their synchronized canonical transcript here,
 * without mutating the stored project, so preview/editor/export do not diverge.
 */
export function createVideoExportCaptionSnapshot(project: CaptionProject): CaptionSegment[] {
  return structuredClone(hydrateProjectWordTimings(project).captions);
}

export function invalidateEncoderProbeCache(encoder?: string) {
  if (!encoder) {
    encoderProbeResults.clear();
    encoderProbeInFlight.clear();
    return;
  }
  const suffix = `\0${encoder}`;
  for (const key of encoderProbeResults.keys()) {
    if (key.endsWith(suffix)) encoderProbeResults.delete(key);
  }
  for (const key of encoderProbeInFlight.keys()) {
    if (key.endsWith(suffix)) encoderProbeInFlight.delete(key);
  }
}

export function invalidateVideoExportCapabilityCache() {
  capabilityCache.invalidate();
  previewCache.invalidate();
  complexAssFilterCache.clear();
  ffmpegVersionCache.clear();
}

function cachedFfmpegVersion() {
  const key = config.ffmpegPath;
  let pending = ffmpegVersionCache.get(key);
  if (!pending) {
    pending = readSmartRenderFfmpegVersion().catch((error) => {
      if (ffmpegVersionCache.get(key) === pending) ffmpegVersionCache.delete(key);
      throw error;
    });
    ffmpegVersionCache.set(key, pending);
  }
  return pending;
}

const resolutionLabels: Record<VideoResolutionPreset, string> = {
  source: 'Original',
  '720p': 'HD 720p',
  '1080p': 'Full HD 1080p',
  '1440p': 'QHD 1440p',
  '2160p': '4K UHD 2160p',
};

function even(value: number) {
  return Math.max(2, Math.round(value / 2) * 2);
}

function ffmpegMetadataValue(value: string | undefined) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || ['unknown', 'unspecified', 'reserved', 'n/a'].includes(raw)) return undefined;
  return raw;
}

function cancellationError() {
  return new Error('Video export cancelled.');
}

function throwIfCancelled(callbacks: RenderCallbacks) {
  if (callbacks.shouldCancel?.()) throw cancellationError();
}

async function emitProgress(callbacks: RenderCallbacks, progress: number, message: string) {
  throwIfCancelled(callbacks);
  await callbacks.onProgress?.(progress, message);
  throwIfCancelled(callbacks);
}

export function parseRate(value: unknown) {
  const raw = String(value || '').trim();
  if (!raw || raw === '0/0') return 0;
  if (raw.includes('/')) {
    const [num, den] = raw.split('/').map(Number);
    return Number.isFinite(num) && Number.isFinite(den) && den !== 0 ? num / den : 0;
  }
  const direct = Number(raw);
  return Number.isFinite(direct) ? direct : 0;
}

function parseSar(value: unknown) {
  const raw = String(value || '').trim();
  const match = raw.match(/^(\d+):(\d+)$/);
  if (!match) return 1;
  const num = Number(match[1]);
  const den = Number(match[2]);
  return num > 0 && den > 0 ? num / den : 1;
}

function streamRotation(stream: ProbeStream) {
  const sideRotation = stream.side_data_list
    ?.map((entry) => Number(entry.rotation))
    .find((value) => Number.isFinite(value));
  const raw = Number.isFinite(sideRotation) ? sideRotation! : Number(stream.tags?.rotate || 0);
  if (!Number.isFinite(raw)) return 0;
  const normalized = Math.round(raw) % 360;
  return normalized < 0 ? normalized + 360 : normalized;
}

export function classifyHdr(stream: Pick<ProbeStream, 'codec_tag_string' | 'color_transfer' | 'color_primaries' | 'side_data_list'>): VideoHdrKind {
  const tag = String(stream.codec_tag_string || '').toLowerCase();
  const sideDataText = JSON.stringify(stream.side_data_list || []).toLowerCase();
  if (tag.includes('dvh1') || tag.includes('dvhe') || sideDataText.includes('dovi')) return 'dolby-vision';
  const transfer = String(stream.color_transfer || '').toLowerCase();
  if (transfer === 'smpte2084') return 'hdr10';
  if (transfer === 'arib-std-b67') return 'hlg';
  const primaries = String(stream.color_primaries || '').toLowerCase();
  if (primaries === 'bt2020' && transfer && !['bt709', 'iec61966-2-1'].includes(transfer)) return 'unknown-hdr';
  return 'sdr';
}

function bitDepth(stream: ProbeStream) {
  const declared = Number(stream.bits_per_raw_sample);
  if (Number.isFinite(declared) && declared >= 8) return declared;
  const pix = String(stream.pix_fmt || '').toLowerCase();
  const match = pix.match(/(?:p|le|be)(10|12|14|16)(?:le|be)?$/) || pix.match(/(10|12|14|16)/);
  return match ? Number(match[1]) : 8;
}

function resolutionOptions(source: VideoExportSourceInfo): VideoExportResolutionOption[] {
  return (['source', '720p', '1080p', '1440p', '2160p'] as VideoResolutionPreset[]).map((id) => ({
    id,
    label: resolutionLabels[id],
    ...resolveVideoDimensions(source.displayWidth, source.displayHeight, id),
  }));
}

function displayGeometry(video: ProbeStream) {
  if (!video.width || !video.height) throw new Error('The source does not contain a usable video stream.');
  const rotation = streamRotation(video);
  const sampleAspectRatio = parseSar(video.sample_aspect_ratio);
  let displayWidth = even(video.width * sampleAspectRatio);
  let displayHeight = even(video.height);
  if (rotation === 90 || rotation === 270) [displayWidth, displayHeight] = [displayHeight, displayWidth];
  return { displayWidth, displayHeight, rotation, sampleAspectRatio };
}

async function probePreviewGeometry(inputPath: string) {
  try {
    const { stdout } = await runCommand(config.ffprobePath, [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=width,height,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation',
      '-of', 'json', inputPath,
    ], 'Caption preview geometry probe', 20_000);
    return displayGeometry((JSON.parse(stdout) as ProbePayload).streams?.[0] ?? {});
  } catch { throw new Error('Could not read the source video dimensions for caption preview.'); }
}

export async function probeMedia(inputPath: string): Promise<VideoExportSourceInfo> {
  const { stdout } = await runCommand(config.ffprobePath, [
    '-v', 'error',
    '-show_streams', '-show_format',
    '-of', 'json',
    inputPath,
  ], 'Video metadata probe', 20_000);
  const payload = JSON.parse(stdout) as ProbePayload;
  const video = payload.streams?.find((stream) => stream.codec_type === 'video');
  if (!video?.width || !video.height) throw new Error('The source does not contain a usable video stream.');
  const { displayWidth, displayHeight, rotation } = displayGeometry(video);
  const avgFrameRate = parseRate(video.avg_frame_rate);
  const nominalFrameRate = parseRate(video.r_frame_rate);
  const frameRate = avgFrameRate || nominalFrameRate || 30;
  const durationSeconds = Number(video.duration || payload.format?.duration || 0);
  const durationMs = Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.round(durationSeconds * 1000) : 0;
  const audio = (payload.streams || []).filter((stream) => stream.codec_type === 'audio');
  return {
    width: even(video.width),
    height: even(video.height),
    displayWidth,
    displayHeight,
    rotation,
    durationMs,
    frameRate,
    variableFrameRate: avgFrameRate > 0 && nominalFrameRate > 0 && Math.abs(avgFrameRate - nominalFrameRate) > 0.02,
    videoCodec: String(video.codec_name || 'unknown'),
    pixelFormat: String(video.pix_fmt || 'unknown'),
    bitDepth: bitDepth(video),
    colorPrimaries: ffmpegMetadataValue(video.color_primaries),
    colorTransfer: ffmpegMetadataValue(video.color_transfer),
    colorSpace: ffmpegMetadataValue(video.color_space),
    colorRange: ffmpegMetadataValue(video.color_range),
    hdr: classifyHdr(video),
    audioCodecs: audio.map((stream) => String(stream.codec_name || 'unknown')),
    audioStreams: audio.length,
  };
}

export async function hasComplexAssFilter() {
  const key = config.ffmpegPath;
  let pending = complexAssFilterCache.get(key);
  if (pending) return pending;
  pending = (async () => {
    try {
      const { stdout, stderr } = await runCommand(config.ffmpegPath, ['-hide_banner', '-h', 'filter=ass'], 'FFmpeg ASS shaping probe', 12_000);
      return supportsComplexAssFilterHelp(`${stdout}\n${stderr}`);
    } catch {
      return false;
    }
  })();
  complexAssFilterCache.set(key, pending);
  return pending;
}

export function encoderProbeArgs(capability: Omit<VideoExportEncoderCapability, 'available'>) {
  const settings = normalizeVideoExportSettings({ codec: capability.codec });
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', `color=c=black:s=${ENCODER_PROBE_SIZE}x${ENCODER_PROBE_SIZE}:r=${ENCODER_PROBE_FPS}`,
    '-frames:v', '2', '-an',
    ...encoderArgs(
      { ...capability, available: true },
      settings,
      ENCODER_PROBE_SIZE,
      ENCODER_PROBE_SIZE,
      ENCODER_PROBE_FPS,
      8,
    ),
    '-f', 'null', '-',
  ];
}

function serializeVendorProbe<T>(vendorKey: string, task: () => Promise<T>): Promise<T> {
  const prior = vendorProbeQueues.get(vendorKey) ?? Promise.resolve();
  const next = prior.then(task, task);
  const cleanup = next.then(() => undefined, () => undefined);
  vendorProbeQueues.set(vendorKey, cleanup);
  void cleanup.finally(() => {
    if (vendorProbeQueues.get(vendorKey) === cleanup) vendorProbeQueues.delete(vendorKey);
  });
  return next;
}

async function probeEncoderUsable(definition: Omit<VideoExportEncoderCapability, 'available'>, force = false, now = () => Date.now()) {
  const cacheKey = `${config.ffmpegPath}\0${definition.encoder}`;
  if (!force) {
    const cached = encoderProbeResults.get(cacheKey);
    if (cached) {
      if (cached.available) return true;
      if (!definition.hardware || now() - cached.probedAt < GPU_UNAVAILABLE_RETRY_MS) return false;
    }
    const pending = encoderProbeInFlight.get(cacheKey);
    if (pending) return pending;
  }
  const vendorKey = `${config.ffmpegPath}\0${definition.id}`;
  const run = serializeVendorProbe(vendorKey, async () => {
    try {
      await runCommand(config.ffmpegPath, encoderProbeArgs(definition), `${definition.encoder} encoder probe`, 12_000);
      encoderProbeResults.set(cacheKey, { available: true, probedAt: now() });
      return true;
    } catch {
      encoderProbeResults.set(cacheKey, { available: false, probedAt: now() });
      return false;
    }
  });
  encoderProbeInFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (encoderProbeInFlight.get(cacheKey) === run) encoderProbeInFlight.delete(cacheKey);
  }
}

async function encoderCapabilities(): Promise<VideoExportEncoderCapability[]> {
  // Probe vendors in parallel, but serialize H.264 and HEVC within each vendor
  // so only one hardware encoder session per vendor opens at a time.
  const byVendor = new Map<string, Array<Omit<VideoExportEncoderCapability, 'available'>>>();
  for (const definition of encoderDefinitions) {
    const group = byVendor.get(definition.id) || [];
    group.push(definition);
    byVendor.set(definition.id, group);
  }
  const results = new Map<string, boolean>();
  await Promise.all([...byVendor.values()].map(async (group) => {
    for (const definition of group) {
      results.set(definition.encoder, await probeEncoderUsable(definition));
    }
  }));
  return encoderDefinitions.map((item) => ({ ...item, available: results.get(item.encoder) === true }));
}

export async function diskFreeBytes(dir: string) {
  try {
    await fs.mkdir(dir, { recursive: true });
    const stat = await fs.statfs(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return 0;
  }
}

function projectMediaPath(project: Pick<CaptionProject, 'media'>) {
  return path.join(config.uploadDir, project.media.filename);
}

export async function probeCaptionPreviewCapabilities(project: Pick<CaptionProject, 'id' | 'media'>, appearance: CaptionAppearance, force = false): Promise<CaptionPreviewCapabilities> {
  if (force) {
    invalidateVideoExportCapabilityCache();
    invalidateCaptionFontCache({ system: true });
  }
  const key = JSON.stringify([project.id, project.media.filename, project.media.size, config.ffmpegPath, config.ffprobePath]);
  const [capabilities, fonts] = await Promise.all([
    previewCache.read(key, async () => {
      const [source, subtitlesFilter] = await Promise.all([probePreviewGeometry(projectMediaPath(project)), hasComplexAssFilter()]);
      return { source, subtitlesFilter };
    }),
    fontCapabilities({ staleWhileRevalidate: !force }),
  ]);
  const selected = requireCaptionFont(fonts, appearance);
  return { ...capabilities, fonts: publicCaptionFonts([selected]) };
}

export async function probeVideoExportCapabilities(project: Pick<CaptionProject, 'id' | 'media'>, force = false): Promise<VideoExportCapabilities> {
  const cacheKey = `${project.id}:${project.media.filename}:${project.media.size}`;
  if (force) {
    // A deliberate machine recheck also retires work already in flight. Font
    // changes affect every project's capability snapshot, not only this source.
    invalidateVideoExportCapabilityCache();
    invalidateEncoderProbeCache();
    resetNvdecSessionState();
    invalidateCaptionFontCache({ system: true });
  }
  return capabilityCache.read(cacheKey, () => inspectVideoExportCapabilities(project));
}

function assembleCapabilities(
  source: VideoExportSourceInfo,
  complexAssFilter: boolean,
  encoders: VideoExportEncoderCapability[],
  fonts: Awaited<ReturnType<typeof fontCapabilities>>,
  availableDiskBytes: number,
): VideoExportCapabilities {
  const warnings: string[] = [];
  if (source.variableFrameRate) warnings.push('Variable-frame-rate source detected. Match source preserves source timestamps; a fixed frame rate converts to CFR.');
  if (source.bitDepth > 8 && source.hdr === 'sdr') warnings.push(`${source.bitDepth}-bit SDR source detected. H.264 compatibility output is 8-bit; HEVC software export can preserve 10-bit when available.`);
  if (source.audioStreams > 1) warnings.push(`${source.audioStreams} audio tracks detected. Studio preserves all tracks, copying AAC streams and transcoding other codecs to AAC.`);
  if (source.hdr !== 'sdr') warnings.push('HDR source detected. Captioned-video export is blocked until Studio can preserve HDR appearance without color damage.');
  if (!complexAssFilter) warnings.push('This FFmpeg build does not expose the native ASS/libass complex shaping required for correct Khmer captions.');
  if (!fonts.some((font) => font.available)) warnings.push('No compatible Khmer caption font was found on this system.');
  if (!encoders.some((item) => item.codec === 'h264' && item.available)) warnings.push('No usable H.264 encoder was detected.');
  const blockingReason = source.hdr !== 'sdr'
    ? `This source is ${source.hdr === 'hlg' ? 'HLG HDR' : source.hdr === 'hdr10' ? 'HDR10/PQ' : source.hdr === 'dolby-vision' ? 'Dolby Vision' : 'HDR'}. Studio will not silently flatten HDR during caption rendering. Export SRT instead, or convert the source to SDR in a color-managed editor first.`
    : !complexAssFilter
      ? 'This FFmpeg installation cannot guarantee correct Khmer shaping. Studio requires the native ASS/libass filter with complex shaping; install the reviewed FFmpeg runtime or point FFMPEG_PATH to a compatible build.'
      : !fonts.some((font) => font.available)
        ? 'No compatible Khmer font is available to the local renderer. Install a Khmer font on this computer or add a .ttf/.otf font from Appearance.'
        : !encoders.some((item) => item.available)
          ? 'No usable H.264 or HEVC video encoder was detected in this FFmpeg installation.'
          : undefined;
  return {
    supported: !blockingReason,
    blockingReason,
    source,
    resolutions: resolutionOptions(source),
    encoders,
    fonts: fonts.map(({ id, name, available, boldAvailable, source, removable }) => ({
      ...(id ? { id } : {}), name, available, boldAvailable, source, ...(removable ? { removable: true } : {}),
    })),
    subtitlesFilter: complexAssFilter,
    availableDiskBytes,
    warnings,
  };
}

async function inspectVideoExportCapabilities(project: Pick<CaptionProject, 'media'>): Promise<VideoExportCapabilities> {
  const [source, complexAssFilter, encoders, fonts, availableDiskBytes] = await Promise.all([
    probeMedia(projectMediaPath(project)),
    hasComplexAssFilter(),
    encoderCapabilities(),
    fontCapabilities(),
    diskFreeBytes(config.exportDir),
  ]);
  return assembleCapabilities(source, complexAssFilter, encoders, fonts, availableDiskBytes);
}

async function resolveRenderCapabilities(
  project: CaptionProject,
  appearance: CaptionAppearance,
  settings: VideoExportSettings,
): Promise<VideoExportCapabilities> {
  const [source, complexAssFilter, initialEncoders, initialFonts, availableDiskBytes] = await Promise.all([
    probeMedia(projectMediaPath(project)),
    hasComplexAssFilter(),
    encoderCapabilities(),
    fontCapabilities(),
    diskFreeBytes(config.exportDir),
  ]);
  let fonts = initialFonts;
  const fontReady = (() => {
    try { requireCaptionFont(fonts, appearance); return true; }
    catch { return false; }
  })();
  if (!fonts.some((font) => font.available) || !fontReady) {
    invalidateCaptionFontCache({ system: true });
    fonts = await fontCapabilities();
  }
  let encoders = initialEncoders;
  if (settings.encoder !== 'auto') {
    const requested = encoderDefinitions.find((item) => item.id === settings.encoder && item.codec === settings.codec);
    const current = requested ? encoders.find((item) => item.encoder === requested.encoder) : undefined;
    if (requested && current && !current.available) {
      const rechecked = await probeEncoderUsable(requested, true);
      if (rechecked) {
        encoders = encoders.map((item) => item.encoder === requested.encoder ? { ...item, available: true } : item);
      }
    }
  }
  return assembleCapabilities(source, complexAssFilter, encoders, fonts, availableDiskBytes);
}

function qualityCrf(codec: VideoCodec, quality: VideoQualityPreset) {
  if (codec === 'hevc') return quality === 'high' ? 18 : quality === 'smaller' ? 25 : 21;
  return quality === 'high' ? 17 : quality === 'smaller' ? 23 : 19;
}

export function chooseEncoder(capabilities: VideoExportCapabilities, settings: VideoExportSettings) {
  const available = capabilities.encoders.filter((item) => item.codec === settings.codec && item.available);
  if (!available.length) throw new Error(`No usable ${settings.codec === 'hevc' ? 'HEVC' : 'H.264'} encoder is available.`);
  if (settings.encoder === 'auto') {
    return available.find((item) => item.hardware) || available.find((item) => item.id === 'software') || available[0];
  }
  const requested = available.find((item) => item.id === settings.encoder);
  if (!requested) throw new Error(`${settings.encoder} ${settings.codec.toUpperCase()} encoding is not available on this PC. Choose Auto or another encoder.`);
  return requested;
}

function softwareEncoder(capabilities: VideoExportCapabilities, codec: VideoCodec) {
  return capabilities.encoders.find((item) => item.codec === codec && item.id === 'software' && item.available);
}

export function encoderArgs(capability: VideoExportEncoderCapability, settings: VideoExportSettings, width: number, height: number, fps: number, sourceBitDepth: number) {
  const args = ['-c:v', capability.encoder];
  if (!capability.hardware) {
    args.push('-preset', settings.quality === 'high' ? 'slow' : settings.quality === 'smaller' ? 'fast' : 'medium');
    if (settings.customBitrateMbps) {
      const target = settings.customBitrateMbps;
      args.push('-b:v', `${target.toFixed(2)}M`, '-maxrate', `${(target * 1.5).toFixed(2)}M`, '-bufsize', `${(target * 2).toFixed(2)}M`);
    } else {
      args.push('-crf', String(qualityCrf(settings.codec, settings.quality)));
    }
  } else {
    const target = settings.customBitrateMbps || targetBitrateMbps(width, height, fps, settings.codec, settings.quality);
    args.push('-b:v', `${target.toFixed(2)}M`, '-maxrate', `${(target * 1.5).toFixed(2)}M`, '-bufsize', `${(target * 2).toFixed(2)}M`);
  }
  const preserve10Bit = settings.codec === 'hevc' && !capability.hardware && sourceBitDepth > 8;
  args.push('-pix_fmt', preserve10Bit ? 'yuv420p10le' : 'yuv420p');
  if (settings.codec === 'hevc') args.push('-tag:v', 'hvc1');
  return args;
}

function parseProgressTime(value: string) {
  const match = value.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) return 0;
  return (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000;
}

async function runFfmpegRender(args: string[], durationMs: number, callbacks: RenderCallbacks) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(config.ffmpegPath, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdoutBuffer = '';
    let stderr = '';
    let cancelled = false;
    let lastReported = -1;
    let progressError: unknown = null;
    let progressPromise: Promise<void> = Promise.resolve();
    let settled = false;
    const finish = (operation: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(cancelTimer);
      operation();
    };
    const requestStop = () => {
      if (cancelled) return;
      cancelled = true;
      child.kill();
    };
    const cancelTimer = setInterval(() => {
      if (callbacks.shouldCancel?.()) requestStop();
    }, 250);
    const report = (line: string) => {
      if (!line.startsWith('out_time=')) return;
      const elapsed = parseProgressTime(line.slice('out_time='.length));
      const progress = Math.max(3, Math.min(96, Math.round(elapsed / Math.max(1, durationMs) * 96)));
      if (progress === lastReported) return;
      lastReported = progress;
      progressPromise = progressPromise
        .then(() => emitProgress(callbacks, progress, `Rendering captioned video… ${progress}%`))
        .catch((error) => {
          progressError = error;
          requestStop();
        });
    };
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += String(chunk);
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      lines.forEach(report);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 32_000) stderr = stderr.slice(-32_000);
    });
    child.on('error', (error) => finish(() => reject(new Error(`FFmpeg could not start. ${error.message}`))));
    child.on('close', (code) => finish(() => {
      void progressPromise.finally(() => {
        if (progressError) {
          reject(progressError);
          return;
        }
        if (cancelled || callbacks.shouldCancel?.()) {
          reject(cancellationError());
          return;
        }
        if (code === 0) resolve();
        else reject(new Error(`Video render failed (exit ${code}). ${stderr.trim() || 'FFmpeg did not provide an error message.'}`));
      });
    }));
  });
}

function outputName(project: CaptionProject, preset: VideoResolutionPreset) {
  const base = project.title.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'Sthang-Studio';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${base}-captioned-${preset}-${stamp}-${nanoid(5)}.mp4`;
}

function verifyDefinedMetadata(label: string, expected: string | undefined, actual: string | undefined) {
  if (!expected) return;
  if (actual !== expected) throw new Error(`Export verification failed: ${label} changed from ${expected} to ${actual || 'unspecified'}.`);
}

export function validateVideoExportProbe(
  result: VideoExportSourceInfo,
  expectedWidth: number,
  expectedHeight: number,
  source: VideoExportSourceInfo,
  settings: VideoExportSettings,
) {
  if (result.displayWidth !== expectedWidth || result.displayHeight !== expectedHeight) {
    throw new Error(`Export verification failed: expected ${expectedWidth}×${expectedHeight}, received ${result.displayWidth}×${result.displayHeight}.`);
  }
  const durationTolerance = Math.max(750, Math.ceil(1000 / Math.max(1, result.frameRate)) * 2);
  if (source.durationMs > 0 && Math.abs(result.durationMs - source.durationMs) > durationTolerance) {
    throw new Error(`Export verification failed: output duration differs from the source by ${Math.abs(result.durationMs - source.durationMs)} ms.`);
  }
  if (result.audioStreams !== source.audioStreams) {
    throw new Error(`Export verification failed: expected ${source.audioStreams} audio track${source.audioStreams === 1 ? '' : 's'}, received ${result.audioStreams}.`);
  }
  if (source.audioStreams > 0 && !result.audioCodecs.every((codec) => codec.toLowerCase() === 'aac')) {
    throw new Error(`Export verification failed: expected AAC audio output, received ${result.audioCodecs.join(', ') || 'none'}.`);
  }
  if (settings.frameRate !== 'source') {
    const expectedFrameRate = Number(settings.frameRate);
    const tolerance = Math.max(0.05, expectedFrameRate * 0.002);
    if (Math.abs(result.frameRate - expectedFrameRate) > tolerance) {
      throw new Error(`Export verification failed: requested ${expectedFrameRate} fps, received ${result.frameRate.toFixed(3)} fps.`);
    }
  } else if (result.frameRate <= source.frameRate / 2) {
    throw new Error(`Export verification failed: the average frame rate fell from ${source.frameRate.toFixed(3)} to ${result.frameRate.toFixed(3)} fps with Match source.`);
  }
  if (result.rotation !== 0) throw new Error(`Export verification failed: unexpected ${result.rotation}° rotation metadata remains on the output.`);
  if (source.hdr === 'sdr') {
    verifyDefinedMetadata('color primaries', source.colorPrimaries, result.colorPrimaries);
    verifyDefinedMetadata('color transfer', source.colorTransfer, result.colorTransfer);
    verifyDefinedMetadata('color space', source.colorSpace, result.colorSpace);
    verifyDefinedMetadata('color range', source.colorRange, result.colorRange);
  }
  const expectedCodec = settings.codec === 'hevc' ? ['hevc', 'h265'] : ['h264', 'avc1'];
  if (!expectedCodec.some((value) => result.videoCodec.toLowerCase().includes(value))) {
    throw new Error(`Export verification failed: unexpected output video codec ${result.videoCodec}.`);
  }
}

async function validateRenderedVideo(outputPath: string, expectedWidth: number, expectedHeight: number, source: VideoExportSourceInfo, settings: VideoExportSettings) {
  const result = await probeMedia(outputPath);
  validateVideoExportProbe(result, expectedWidth, expectedHeight, source, settings);
  const stat = await fs.stat(outputPath);
  if (!stat.isFile() || stat.size === 0) throw new Error('Export verification failed: output file is empty or incomplete.');
  return { result, sizeBytes: stat.size };
}

export async function decodeSpotCheck(outputPath: string, durationMs: number) {
  const points = Array.from(new Set([0, Math.max(0, Math.round(durationMs / 2 - 100)), Math.max(0, durationMs - 1000)]));
  for (const point of points) {
    const { stdout } = await runCommand(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-ss', (point / 1000).toFixed(3), '-i', outputPath,
      '-map', '0:v:0', '-frames:v', '1', '-progress', 'pipe:1', '-f', 'null', '-',
    ], 'Export decode verification', 30_000);
    if (!/^frame=\s*[1-9]\d*\s*$/m.test(stdout)) throw new Error(`Export verification failed: no video frame decoded at ${point} ms.`);
  }
}

function buildRenderPlan(
  project: CaptionProject,
  assPath: string,
  partialPath: string,
  fontDirectory: string,
  settings: VideoExportSettings,
  source: VideoExportSourceInfo,
  encoder: VideoExportEncoderCapability,
  width: number,
  height: number,
  outputFps: number,
  useNvdec: boolean,
) {
  const baseFilters = [
    ...nvdecCpuFilterPrefix(useNvdec, source),
    `scale=${width}:${height}:flags=lanczos`,
    'setsar=1',
    ...(settings.frameRate === 'source' ? [] : [`fps=fps=${settings.frameRate}`]),
  ];
  const videoFilters = [...baseFilters, buildAssCaptionFilter(assPath, fontDirectory)];
  const stableVideoFilters = [...baseFilters, 'ass=filename=<ass>:fontsdir=<fonts>:shaping=complex:alpha=1'];
  const encArgs = encoderArgs(encoder, settings, width, height, outputFps, source.bitDepth);
  const gridEligible = settings.frameRate === 'source'
    && shouldEmitSmartRenderGrid(process.platform, encoder.encoder, source.durationMs);
  const gridArgs = gridEligible ? buildSmartRenderGridArgs(source.durationMs) : [];
  const audioArgs: string[] = [];
  if (source.audioStreams > 0) {
    for (let index = 0; index < source.audioStreams; index += 1) {
      const codec = String(source.audioCodecs[index] || '').toLowerCase();
      if (codec === 'aac') audioArgs.push(`-c:a:${index}`, 'copy');
      else audioArgs.push(`-c:a:${index}`, 'aac', `-b:a:${index}`, '192k');
    }
  }
  const colorArgs: string[] = [];
  if (source.colorPrimaries) colorArgs.push('-color_primaries', source.colorPrimaries);
  if (source.colorTransfer) colorArgs.push('-color_trc', source.colorTransfer);
  if (source.colorSpace) colorArgs.push('-colorspace', source.colorSpace);
  if (source.colorRange) colorArgs.push('-color_range', source.colorRange);
  const metadataArgs = ['-map_metadata', '0', '-metadata:s:v:0', 'rotate=0'];
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-progress', 'pipe:1', '-stats_period', '0.5',
    ...hwDecodeInputArgs(useNvdec),
    '-copyts', '-i', projectMediaPath(project),
    '-map', '0:v:0', '-map', '0:a?',
    '-vf', videoFilters.join(','),
    ...encArgs,
    ...gridArgs,
    ...audioArgs,
    ...colorArgs,
    ...metadataArgs,
    '-movflags', '+faststart',
    // The fps filter already sets CFR when requested. A second CFR conversion
    // at the muxer can pad a positive source start with duplicate frames.
    '-fps_mode', 'vfr',
    partialPath,
  ];
  return {
    args,
    videoFilters,
    stableVideoFilters,
    encoderArgs: encArgs,
    gridEligible,
    audioArgs,
    colorArgs,
    metadataArgs,
    fpsMode: 'vfr',
  };
}

export function validateStyledCaptionTiming(captions: readonly Pick<CaptionSegment, 'text' | 'startMs' | 'endMs'>[]) {
  const index = captions.findIndex((cue) => cue.text.trim() && captionRenderTime(cue.endMs) <= captionRenderTime(cue.startMs));
  if (index !== -1) throw new Error(`Caption ${index + 1} collapses on the 10 ms ASS timing grid. Adjust its timing before styled export.`);
}

export async function renderCaptionedVideo(
  project: CaptionProject,
  captions: CaptionSegment[],
  appearanceInput: Partial<CaptionAppearance> | undefined,
  settingsInput: Partial<VideoExportSettings> | undefined,
  callbacks: RenderCallbacks = {},
): Promise<VideoExportResult> {
  if (!captions.some((caption) => caption.text.trim())) throw new Error('There are no captions to burn into this video.');
  validateStyledCaptionTiming(captions);
  const settings = normalizeVideoExportSettings(settingsInput);
  const appearance = normalizeCaptionAppearance(appearanceInput);
  callbacks.onStage?.('export.capabilities');
  const capabilities = await resolveRenderCapabilities(project, appearance, settings);
  if (!capabilities.supported) throw new Error(capabilities.blockingReason || 'Captioned-video export is not available on this PC.');
  requireCaptionFont(capabilities.fonts, appearance);
  const dimensions = resolveVideoDimensions(capabilities.source.displayWidth, capabilities.source.displayHeight, settings.resolution);
  const outputFps = settings.frameRate === 'source' ? capabilities.source.frameRate : settings.frameRate;
  let encoder = chooseEncoder(capabilities, settings);
  const estimatedBytes = estimateVideoExportBytes(capabilities.source, settings);
  const freeBytes = capabilities.availableDiskBytes;
  const reserveBytes = Math.max(256 * 1024 * 1024, Math.ceil(estimatedBytes * 1.25));
  if (freeBytes > 0 && freeBytes < reserveBytes) {
    throw new Error(`Not enough free disk space for this export. Studio estimates about ${Math.ceil(estimatedBytes / 1024 / 1024)} MB and keeps extra safety space while rendering.`);
  }

  const workDir = path.join(config.exportDir, '.working', `${project.id}-${nanoid(8)}`);
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(config.exportDir, { recursive: true });
  const assPath = path.join(workDir, 'captions.ass');
  const filename = outputName(project, settings.resolution);
  const finalPath = path.join(config.exportDir, filename);
  const partialPath = path.join(workDir, `${filename}.partial.mp4`);
  try {
    await emitProgress(callbacks, 2, 'Preparing caption appearance and output settings…');
    callbacks.onStage?.('export.fonts');
    const fontDirectory = await prepareCaptionFonts(workDir, appearance);
    await emitProgress(callbacks, 2, 'Checking caption bounds before rendering…');
    callbacks.onStage?.('export.overflow');
    const assDocument = buildAssDocument(captions, appearance, dimensions.width, dimensions.height);
    try {
      await validateCaptionOverflow({
        captions,
        appearance,
        width: dimensions.width,
        height: dimensions.height,
        fontDirectory,
        workDir,
        shouldCancel: callbacks.shouldCancel,
        cacheScope: project.id,
        compiledDocument: assDocument,
      });
    } catch (error) {
      throwIfCancelled(callbacks);
      throw error;
    }
    callbacks.onStage?.('export.ass');
    await fs.writeFile(assPath, assDocument, 'utf8');
    throwIfCancelled(callbacks);

    const isCancelled = () => Boolean(callbacks.shouldCancel?.());
    const sourcePath = projectMediaPath(project);
    let smartContext: { ffmpegVersion: string; fontDirectorySha256: string } | null = null;
    const ensureSmartContext = async () => {
      if (smartContext) return smartContext;
      try {
        const [ffmpegVersion, fontDirectorySha256] = await Promise.all([
          cachedFfmpegVersion(),
          hashSmartRenderFontDirectory(fontDirectory),
        ]);
        smartContext = { ffmpegVersion, fontDirectorySha256 };
        return smartContext;
      } catch {
        return null;
      }
    };
    const computeIdentity = async (
      plan: ReturnType<typeof buildRenderPlan>,
      useNvdec: boolean,
    ) => {
      if (!plan.gridEligible) return null;
      const ctx = await ensureSmartContext();
      if (!ctx) return null;
      return computeSmartRenderIdentity({
        ffmpegPath: config.ffmpegPath,
        ffmpegVersion: ctx.ffmpegVersion,
        sourceMedia: {
          filename: project.media.filename,
          size: project.media.size,
          originalName: project.media.originalName,
        },
        renderArgs: {
          width: dimensions.width,
          height: dimensions.height,
          videoFilters: plan.stableVideoFilters,
          fontDirectorySha256: ctx.fontDirectorySha256,
          encoderArgs: plan.encoderArgs,
          colorArgs: plan.colorArgs,
          audioArgs: plan.audioArgs,
          fpsMode: plan.fpsMode,
          metadataArgs: plan.metadataArgs,
        },
        decodeMode: useNvdec ? 'nvdec' : 'cpu',
      });
    };

    const verifyPartialAndHash = async () => {
      throwIfCancelled(callbacks);
      callbacks.onStage?.('export.verify');
      const hashAbort = new AbortController();
      const hashTask = callbacks.beforePublish
        ? hashExportFile(partialPath, callbacks.shouldCancel, hashAbort.signal)
        : undefined;
      hashTask?.catch(() => {});
      let verified: Awaited<ReturnType<typeof validateRenderedVideo>>;
      try {
        await emitProgress(callbacks, 97, 'Verifying video, audio, dimensions, and duration…');
        verified = await validateRenderedVideo(partialPath, dimensions.width, dimensions.height, capabilities.source, settings);
        throwIfCancelled(callbacks);
        await decodeSpotCheck(partialPath, verified.result.durationMs);
        throwIfCancelled(callbacks);
      } catch (error) {
        hashAbort.abort();
        if (hashTask) await hashTask.catch(() => {});
        throw error;
      }
      return { verified, hashTask, hashAbort };
    };

    const coldRenderAndVerify = async (activeEncoder: VideoExportEncoderCapability) => {
      const initialUseNvdec = shouldUseNvdecDecode(activeEncoder, capabilities.source);
      return runWithNvdecFallback({
        useNvdec: initialUseNvdec,
        isCancelled,
        attempt: async (useNvdec) => {
          const plan = buildRenderPlan(
            project, assPath, partialPath, fontDirectory, settings, capabilities.source,
            activeEncoder, dimensions.width, dimensions.height, outputFps, useNvdec,
          );
          await fs.rm(partialPath, { force: true }).catch(() => {});
          await runFfmpegRender(plan.args, capabilities.source.durationMs, callbacks);
          const output = await verifyPartialAndHash();
          return { ...output, plan, useNvdec };
        },
      });
    };

    callbacks.onStage?.('export.render');
    let verified: Awaited<ReturnType<typeof validateRenderedVideo>>;
    let hashTask: Promise<{ sha256: string; sizeBytes: number }> | undefined;
    let hashAbort: AbortController | undefined;
    let finalPlan: ReturnType<typeof buildRenderPlan> | undefined;
    let finalUseNvdec = false;

    const initialUseNvdec = shouldUseNvdecDecode(encoder, capabilities.source);
    const initialPlan = buildRenderPlan(
      project, assPath, partialPath, fontDirectory, settings, capabilities.source,
      encoder, dimensions.width, dimensions.height, outputFps, initialUseNvdec,
    );
    let smartUsed = false;
    const initialIdentity = await computeIdentity(initialPlan, initialUseNvdec);
    if (initialIdentity) {
      const smart = await trySmartReExport({
        projectId: project.id,
        identityHash: initialIdentity,
        sourcePath,
        assDocument,
        workDir,
        partialPath,
        coldVfChain: initialPlan.videoFilters.join(','),
        encoder: encoder.encoder,
        encoderArgs: initialPlan.encoderArgs,
        colorArgs: initialPlan.colorArgs,
        durationMs: capabilities.source.durationMs,
        settings,
        decodeMode: initialUseNvdec ? 'nvdec' : 'cpu',
        shouldCancel: callbacks.shouldCancel,
      });
      if (smart.used) {
        try {
          ({ verified, hashTask, hashAbort } = await verifyPartialAndHash());
          finalPlan = initialPlan;
          finalUseNvdec = initialUseNvdec;
          smartUsed = true;
        } catch (error) {
          throwIfCancelled(callbacks);
          await fs.rm(partialPath, { force: true }).catch(() => {});
          callbacks.onStage?.('export.render');
        }
      }
    }

    if (!smartUsed) {
      try {
        ({ verified, hashTask, hashAbort, plan: finalPlan, useNvdec: finalUseNvdec } = await coldRenderAndVerify(encoder));
      } catch (error) {
        throwIfCancelled(callbacks);
        if (settings.encoder !== 'auto' && encoder.hardware) {
          invalidateEncoderProbeCache(encoder.encoder);
          throw error;
        }
        const fallback = settings.encoder === 'auto' && encoder.hardware ? softwareEncoder(capabilities, settings.codec) : undefined;
        if (!fallback || (error instanceof Error && error.message === 'Video export cancelled.')) throw error;
        encoder = fallback;
        callbacks.onStage?.('export.render-retry');
        await emitProgress(callbacks, 3, `The preferred GPU encoder could not finish this render. Retrying safely with ${fallback.label.toLowerCase()} encoding…`);
        ({ verified, hashTask, hashAbort, plan: finalPlan, useNvdec: finalUseNvdec } = await coldRenderAndVerify(encoder));
      }
    }

    try {
      throwIfCancelled(callbacks);
      await emitProgress(callbacks, 99, 'Finalizing export…');
      throwIfCancelled(callbacks);
      const result: VideoExportResult = {
        filename,
        url: `/exports/${encodeURIComponent(filename)}`,
        sizeBytes: verified!.sizeBytes,
        width: verified!.result.displayWidth,
        height: verified!.result.displayHeight,
        frameRate: verified!.result.frameRate,
        videoCodec: settings.codec,
        encoder: encoder.encoder,
        audioCodec: verified!.result.audioCodecs[0] || null,
        durationMs: verified!.result.durationMs,
        createdAt: new Date().toISOString(),
      };
      let publishedSha256: string | undefined;
      if (callbacks.beforePublish) {
        const hashed = await hashTask!;
        if (hashed.sizeBytes !== result.sizeBytes) throw new Error('The verified video changed before publication.');
        publishedSha256 = hashed.sha256;
        throwIfCancelled(callbacks);
        callbacks.onStage?.('export.publish');
        await callbacks.beforePublish(result, hashed.sha256);
      } else {
        callbacks.onStage?.('export.publish');
      }
      throwIfCancelled(callbacks);
      await fs.rename(partialPath, finalPath);
      if (finalPlan?.gridEligible) {
        const manifestIdentity = await computeIdentity(finalPlan, finalUseNvdec);
        if (manifestIdentity) {
          await recordSmartRenderManifest({
            projectId: project.id,
            identityHash: manifestIdentity,
            sourcePath,
            exportFilename: filename,
            assDocument,
            sha256: publishedSha256,
            shouldCancel: callbacks.shouldCancel,
          });
        }
      }
      return result;
    } catch (error) {
      hashAbort?.abort();
      if (hashTask) await hashTask.catch(() => {});
      throw error;
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
