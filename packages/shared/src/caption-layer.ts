import type { ProcessingJobType } from './index.js';

export interface CaptionLayerFrameRate {
  num: number;
  den: number;
}

export interface CaptionLayerExportResult {
  filename: string;
  url: string;
  sizeBytes: number;
  width: number;
  height: number;
  frameRate: number;
  frameRateNum: number;
  frameRateDen: number;
  frameCount: number;
  uniqueStates: number;
  durationMs: number;
  codec: 'png';
  container: 'mov';
  createdAt: string;
}

export const CAPTION_LAYER_STANDARD_RATES: readonly CaptionLayerFrameRate[] = [
  { num: 24000, den: 1001 },
  { num: 24, den: 1 },
  { num: 25, den: 1 },
  { num: 30000, den: 1001 },
  { num: 30, den: 1 },
  { num: 48, den: 1 },
  { num: 50, den: 1 },
  { num: 60000, den: 1001 },
  { num: 60, den: 1 },
];

function rateValue(rate: CaptionLayerFrameRate) {
  return rate.num / rate.den;
}

function nearestStandardRate(fps: number): CaptionLayerFrameRate {
  const minFps = rateValue(CAPTION_LAYER_STANDARD_RATES[0]);
  const maxFps = rateValue(CAPTION_LAYER_STANDARD_RATES[CAPTION_LAYER_STANDARD_RATES.length - 1]);
  const clamped = Math.max(minFps, Math.min(maxFps, fps));
  let best = CAPTION_LAYER_STANDARD_RATES[0];
  let bestDiff = Math.abs(clamped - rateValue(best));
  for (let i = 1; i < CAPTION_LAYER_STANDARD_RATES.length; i += 1) {
    const candidate = CAPTION_LAYER_STANDARD_RATES[i];
    const diff = Math.abs(clamped - rateValue(candidate));
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * Snap source frame rates to an exact standard constant frame rate for NLE
 * caption-layer timelines. Prefers a standard nominal rate within 0.1%,
 * otherwise snaps the average rate (clamped to [24000/1001, 60]).
 */
export function snapCaptionLayerFrameRate(nominalFps: number, avgFps: number): CaptionLayerFrameRate {
  if (Number.isFinite(nominalFps) && nominalFps > 0) {
    let bestMatch: CaptionLayerFrameRate | undefined;
    let bestRel = Infinity;
    for (const candidate of CAPTION_LAYER_STANDARD_RATES) {
      const value = rateValue(candidate);
      const rel = Math.abs(nominalFps - value) / value;
      if (rel <= 0.001 && rel < bestRel) {
        bestMatch = candidate;
        bestRel = rel;
      }
    }
    if (bestMatch) return bestMatch;
  }
  const basis = Number.isFinite(avgFps) && avgFps > 0
    ? avgFps
    : (Number.isFinite(nominalFps) && nominalFps > 0 ? nominalFps : 30);
  return nearestStandardRate(basis);
}

type ExactDuration = { numerator: bigint; denominator: bigint };

/** Exact integer ceiling of duration (in seconds) multiplied by the output rate. */
export function captionLayerFrameCount(duration: number | ExactDuration, rate: CaptionLayerFrameRate): number {
  const { numerator, denominator } = typeof duration === 'number'
    ? { numerator: BigInt(Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 1), denominator: 1000n }
    : duration;
  const num = numerator * BigInt(rate.num);
  const den = denominator * BigInt(rate.den);
  const frames = Number((num + den - 1n) / den);
  return Math.max(1, frames);
}

/** Exact QuickTime track timescale and single-entry sample delta for a standard rate. */
export function captionLayerTimescale(rate: CaptionLayerFrameRate): { timescale: number; sampleDelta: number } {
  if (rate.den === 1001) {
    return { timescale: rate.num, sampleDelta: 1001 };
  }
  return { timescale: rate.num * 1000, sampleDelta: 1000 };
}

/** Distinguish non-blocking export jobs from caption-editing processing jobs. */
export function isExportJobType(type: ProcessingJobType): boolean {
  return type === 'export-video' || type === 'export-caption-layer';
}
