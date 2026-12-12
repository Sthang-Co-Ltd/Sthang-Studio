import fs from 'node:fs/promises';
import path from 'node:path';
import { createAssStateComposer } from './caption-ass-paint.js';
import { PreviewFontCache, type FontLease } from './preview-font-cache.js';
import { discoverCaptionFonts, invalidateCaptionFontCache } from './font-library.js';
import { toWindowsExtendedPath } from './temp-directory.js';
import {
  normalizeCaptionAppearance, captionRenderTime, prepareCaptionTimeline,
  resolveCaptionLayoutMetrics,
  type CaptionAppearance, type CaptionSegment, type VideoExportFontCapability,
} from '@kcs/shared';

export async function fontCapabilities(options?: { staleWhileRevalidate?: boolean }) {
  return discoverCaptionFonts(options);
}

export class CaptionFontUnavailableError extends Error {
  readonly code = 'font-unavailable';
}

export type CaptionPreviewPaint = 'exact' | 'resting';

export function captionPreviewPaintAppearance(appearance: CaptionAppearance, paint?: CaptionPreviewPaint): CaptionAppearance {
  return paint === 'resting' ? { ...appearance, motionPreset: 'none' } : appearance;
}

/** Reject a changed typeface/weight rather than quietly restyling a creator's work. */
export function requireCaptionFont<T extends VideoExportFontCapability>(fonts: T[], appearance: CaptionAppearance): T {
  const font = fonts.find((item) => item.name === appearance.fontFamily && item.available);
  if (!font) throw new CaptionFontUnavailableError(`The saved font “${appearance.fontFamily}” is unavailable. Choose an available font in Appearance; your saved choice has not been changed.`);
  if (appearance.bold && !font.boldAvailable) throw new CaptionFontUnavailableError(`Bold “${appearance.fontFamily}” is unavailable. Turn off Bold or choose a font with an installed bold face in Appearance.`);
  return font;
}

/** Local copies pin both paths to the same reviewed faces and avoid scanning every system font.
 * These files are private working data, removed with the render directory; they are never served.
 */
async function copyCaptionFonts(workDir: string, appearance: CaptionAppearance) {
  const fonts = await fontCapabilities();
  const font = requireCaptionFont(fonts, appearance);
  const directory = path.join(workDir, 'fonts');
  await fs.mkdir(directory, { recursive: true });
  await fs.copyFile(font.regularPath, path.join(directory, `regular${path.extname(font.regularPath)}`));
  if (appearance.bold && font.boldPath) await fs.copyFile(font.boldPath, path.join(directory, `bold${path.extname(font.boldPath)}`));
  return directory;
}

export async function prepareCaptionFonts(workDir: string, appearance: CaptionAppearance) {
  try { return await copyCaptionFonts(workDir, appearance); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  invalidateCaptionFontCache({ system: true });
  return copyCaptionFonts(workDir, appearance);
}

const previewFontCache = new PreviewFontCache();

/** Reuse font-only staging across preview batches; native layout math is unchanged. */
export async function preparePreviewFonts(workDir: string, appearance: CaptionAppearance): Promise<FontLease> {
  try {
    const fonts = await fontCapabilities({ staleWhileRevalidate: true });
    const font = requireCaptionFont(fonts, appearance);
    const faces = [{ source: font.regularPath, name: `regular${path.extname(font.regularPath)}` }];
    if (appearance.bold && font.boldPath) faces.push({ source: font.boldPath, name: `bold${path.extname(font.boldPath)}` });
    const lease = await previewFontCache.acquire(path.dirname(workDir), faces);
    if (lease) return lease;
  } catch (error) {
    // Optional staging reuse may fail. The original isolated path still performs
    // the authoritative availability/weight checks and supplies actionable errors.
    if (error instanceof CaptionFontUnavailableError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      invalidateCaptionFontCache({ system: true });
  }
  return { directory: await prepareCaptionFonts(workDir, appearance), release() {} };
}

function assTimestamp(ms: number) {
  const cs = captionRenderTime(ms) / 10;
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs % 360000 / 6000)).padStart(2, '0')}:${String(Math.floor(cs % 6000 / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

export { escapeAssText } from './caption-ass-paint.js';

function assColor(hex: string, opacity = 1) {
  const value = hex.slice(1);
  const alpha = Math.round((1 - opacity) * 255).toString(16).toUpperCase().padStart(2, '0');
  return `&H${alpha}${value.slice(4, 6)}${value.slice(2, 4)}${value.slice(0, 2)}`;
}

/** The only caption appearance recipe. Both native preview and finished MP4 consume this. */
export function buildAssDocument(
  captions: CaptionSegment[],
  appearanceInput: Partial<CaptionAppearance> | undefined,
  width: number,
  height: number,
  visibilityMask?: ReadonlySet<number>,
  sampleAtMs?: number,
  stateCaptionIndices?: Map<string, number[]>,
) {
  return compileAss(captions, appearanceInput, width, height, visibilityMask, sampleAtMs, stateCaptionIndices).document;
}

/** Freeze the actual compiled paint for cache identity while writing the full
 * timeline for libass. Planning, word offsets and shaping tags are shared. */
export function buildPreviewAssDocuments(captions: CaptionSegment[], appearance: CaptionAppearance, width: number,
  height: number, timesMs: readonly number[], mask?: ReadonlySet<number>) {
  return compileAss(captions, appearance, width, height, mask, undefined, undefined, timesMs);
}

function compileAss(captions: CaptionSegment[], appearanceInput: Partial<CaptionAppearance> | undefined,
  width: number, height: number, visibilityMask?: ReadonlySet<number>, sampleAtMs?: number,
  stateCaptionIndices?: Map<string, number[]>, timesMs: readonly number[] = []) {
  const a = normalizeCaptionAppearance(appearanceInput);
  const highlightWords = a.highlightMode === 'word';
  const { fontSize, outline, shadow, glow, glowBlur, padding, glowEnabled, side, bottom } = resolveCaptionLayoutMetrics(a, width, height);
  const timeline = prepareCaptionTimeline(captions, highlightWords);
  const alignment = a.alignment === 'left' ? 1 : a.alignment === 'right' ? 3 : 2;
  const style = (name: string, text: string, edge: string, back: string, border: number, edgeWidth: number, shadowWidth: number) =>
    `Style: ${name},${a.fontFamily.replace(/[\r\n,]/g, ' ')},${fontSize},${text},${text},${edge},${back},${a.bold ? -1 : 0},0,0,0,100,100,0,0,${border},${edgeWidth},${shadowWidth},${alignment},${side},${side},${bottom},${highlightWords ? -1 : 1}`;
  const styles = [style('Default', assColor(a.textColor), assColor(a.outlineColor), assColor('#000000', 0.88), 1, outline, shadow)];
  // An independent lower layer keeps background color/padding from replacing the glyph outline.
  if (a.backgroundEnabled) styles.unshift(style('Background', assColor(a.textColor, 0), assColor(a.backgroundColor, a.backgroundOpacity), assColor(a.backgroundColor, 0), 3, padding, 0));
  // Glow is a paint-only lower glyph layer. A wider translucent outline plus a bounded
  // native blur creates the halo without changing font metrics, wrapping, alignment,
  // or the shaped text run. The blur itself is attached only to Glow events below.
  if (glowEnabled) styles.unshift(style('Glow', assColor(a.glowColor!, 0), assColor(a.glowColor!, a.glowOpacity), assColor(a.glowColor!, 0), 1, glow, 0));
  // A single block per active interval gives overlaps stable line layout after a seek.
  // Libass collision placement otherwise depends on which earlier frames were rendered.
  // Stored cue boundaries and SRT stay untouched; only the burned-in composition is grouped.
  const { states: plannedStates } = timeline.plan(a);
  const sampledState = sampleAtMs === undefined
    ? undefined
    : plannedStates.find((state) => sampleAtMs >= state.atMs && sampleAtMs < state.endMs);
  const renderStates = sampleAtMs === undefined
    ? plannedStates
    : sampledState ? [{ ...sampledState, atMs: 0, endMs: 1000 }] : [];
  const sampleEvents = new Array<string>(timesMs.length).fill('');
  const priorEvents: Array<string | undefined> = new Array(timesMs.length);
  const samplePoints = timesMs.flatMap((time, index) => {
    // Some vf_ass builds truncate PTS * av_q2d(time_base) * 1000. At e.g.
    // 8030 ms this can select 8029 ms instead. Retain both sides if this
    // clock is on an ASS boundary, so the key is sound on either runtime.
    const current = { time, index, prior: false };
    if (time % 10 || Math.trunc(time * 0.001 * 1000) >= time) return [current];
    priorEvents[index] = '';
    return [{ time: time - 1, index, prior: true }, current];
  });
  let nextSample = 0;
  const composeState = createAssStateComposer({
    captions, paintSpans: timeline.paintSpans, appearance: a, width, height, glowEnabled, glowBlur, visibilityMask,
  });
  const events: string[] = [];
  let cueKey = '';
  let indices: number[] = [];
  for (const state of renderStates) {
    if (!state.key) continue;
    // Word and opacity transitions often leave the active cue list unchanged.
    if (state.key !== cueKey) {
      cueKey = state.key;
      indices = cueKey.split(',').map(Number);
    }
    const times = `${assTimestamp(state.atMs)},${assTimestamp(state.endMs)}`;
    stateCaptionIndices?.set(times, indices.slice());
    const output = composeState(state, indices, times);
    events.push(output);
    let frozen: string | undefined;
    while (nextSample < samplePoints.length && samplePoints[nextSample].time < state.endMs) {
      const point = samplePoints[nextSample++];
      if (point.time >= state.atMs) {
        const samples = point.prior ? priorEvents : sampleEvents;
        frozen ??= retimePaint(output, 0, 1000);
        samples[point.index] = frozen;
      }
    }
  }
  const header = `\uFEFF[Script Info]\nScriptType: v4.00+\nLanguage: km\nPlayResX: ${width}\nPlayResY: ${height}\nWrapStyle: 0\nScaledBorderAndShadow: yes\nYCbCr Matrix: None\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n${styles.join('\n')}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
  const samples = sampleEvents.map((paint, index) => {
    const prior = priorEvents[index];
    if (prior === undefined || prior === paint) return header + paint + '\n';
    // Preserve the native sample clock and both possible paints in this
    // single-frame ASS document. Stream output still uses the original timeline.
    const time = timesMs[index];
    const adjacent = [retimePaint(prior, time - 10, time), retimePaint(paint, time, time + 10)].filter(Boolean);
    return header + '; Sample at ' + time + ' ms\n' + adjacent.join('\n') + '\n';
  });
  return { document: header + events.join('\n') + '\n', samples };
}

function retimePaint(events: string, startMs: number, endMs: number) {
  const times = assTimestamp(startMs) + ',' + assTimestamp(endMs) + ',';
  return events.split('\n').map((event) => event.replace(/^(Dialogue: \d+,)[^,]+,[^,]+,/, (_, layer: string) => layer + times)).join('\n');
}

function filterPath(filePath: string) {
  // Both FFmpeg option parsing and filtergraph parsing consume escaping. No shell is involved.
  // On Windows, FFmpeg/libass fopen fails at MAX_PATH (260) unless given a \\?\ extended path
  // with native backslashes. Apply from 235 chars so fontsdir + \regular.ttf also stays covered.
  // A drive-qualified or UNC path is required. Keep POSIX paths such as /tmp/... literal.
  if (process.platform === 'win32' && filePath.length >= 235 && /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(filePath)) {
    const extended = toWindowsExtendedPath(filePath);
    return extended.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''");
  }
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''");
}

export function buildAssCaptionFilter(assPath: string, fontDirectory: string) {
  return `ass=filename='${filterPath(assPath)}':fontsdir='${filterPath(fontDirectory)}':shaping=complex:alpha=1`;
}
