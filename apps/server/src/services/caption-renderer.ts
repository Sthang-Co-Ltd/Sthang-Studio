import fs from 'node:fs/promises';
import path from 'node:path';
import { PreviewFontCache, type FontLease } from './preview-font-cache.js';
import { discoverCaptionFonts, invalidateCaptionFontCache } from './font-library.js';
import {
  normalizeCaptionAppearance, captionRenderTime, captionWordBreakOffsets, planCaptionRenderStates, compileHighlightPlan,
  type CaptionAppearance, type CaptionSegment, type PaintSpan, type VideoExportFontCapability,
} from '@kcs/shared';

export async function fontCapabilities(options?: { staleWhileRevalidate?: boolean }) {
  return discoverCaptionFonts(options);
}

export class CaptionFontUnavailableError extends Error {
  readonly code = 'font-unavailable';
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

/** Libass supports escaped braces. An empty override block separates a literal backslash
 * from N/n/h or a following brace without changing the visible characters or glyph advance.
 */
export function escapeAssText(text: string) {
  return text.replace(/\\|\{|\}|\r?\n/g, (character) => {
    if (character === '\\') return '\\{}';
    if (character === '{') return '\\{';
    if (character === '}') return '\\}';
    return '\\N';
  });
}

function assColor(hex: string, opacity = 1) {
  const value = hex.slice(1);
  const alpha = Math.round((1 - opacity) * 255).toString(16).toUpperCase().padStart(2, '0');
  return `&H${alpha}${value.slice(4, 6)}${value.slice(2, 4)}${value.slice(0, 2)}`;
}

function assOverrideColor(hex: string) {
  const value = hex.slice(1);
  return `&H${value.slice(4, 6)}${value.slice(2, 4)}${value.slice(0, 2)}&`;
}

function assOverrideAlpha(opacity: number) {
  const bounded = Math.max(0, Math.min(1, opacity));
  return `&H${Math.round((1 - bounded) * 255).toString(16).toUpperCase().padStart(2, '0')}&`;
}

type CaptionPaintLayer = 'default' | 'background' | 'glow';

/** Compose cue fade with each layer's own opacity without revealing intentionally
 * transparent glyph fills on Background/Glow or making their base alpha more opaque. */
function temporalOpacityTag(layer: CaptionPaintLayer, opacity: number, appearance: CaptionAppearance) {
  if (layer === 'default') {
    return `{\\1a${assOverrideAlpha(opacity)}\\3a${assOverrideAlpha(opacity)}\\4a${assOverrideAlpha(0.88 * opacity)}}`;
  }
  const layerOpacity = layer === 'background' ? appearance.backgroundOpacity : (appearance.glowOpacity || 0);
  return `{\\1a&HFF&\\3a${assOverrideAlpha(layerOpacity * opacity)}\\4a&HFF&}`;
}

/** Keep break and paint positions in source offsets: no inserted character can
 * invalidate reviewed word timing, literal ASS escaping, or CRLF handling. */
function styledCaptionText(
  caption: CaptionSegment,
  captionIndex: number,
  breakOffsets: readonly number[],
  horizontalScale: number,
  appearance: CaptionAppearance,
  paintSpans: readonly PaintSpan[] | undefined,
  activeWordOffsets: ReadonlyArray<{ captionIndex: number; startOffset: number; endOffset: number }> | undefined,
  forcedColor?: string,
) {
  // The ASS filter does not treat U+200B as a break opportunity. A zero-width
  // ordinary space does, allowing libass to choose lines from real glyph widths.
  // Restore the current soft-pop scale, not an unconditional 100%.
  const tags = breakOffsets.map((at) => ({
    at, order: 0, value: `{\\fscx0} {\\fscx${horizontalScale}}`,
  }));
  if (paintSpans?.length) {
    const active = new Set((activeWordOffsets || [])
      .filter((word) => word.captionIndex === captionIndex)
      .map((word) => `${word.startOffset}:${word.endOffset}`));
    const baseColor = assOverrideColor(forcedColor || appearance.textColor);
    const highlightColor = assOverrideColor(forcedColor || appearance.highlightColor || appearance.textColor);
    for (const span of paintSpans) {
      const color = active.has(`${span.startOffset}:${span.endOffset}`) ? highlightColor : baseColor;
      tags.push(
        { at: span.startOffset, order: 2, value: `{\\1c${color}}` },
        { at: span.endOffset, order: 1, value: `{\\1c${baseColor}}` },
      );
    }
  }
  tags.sort((left, right) => left.at - right.at || left.order - right.order);
  let cursor = 0;
  let output = '';
  for (const tag of tags) {
    output += escapeAssText(caption.text.slice(cursor, tag.at)) + tag.value;
    cursor = tag.at;
  }
  return output + escapeAssText(caption.text.slice(cursor));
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
  const scale = height / 1080;
  const fontSize = Math.round(a.fontSize1080 * scale * 10) / 10;
  const outline = Math.round(a.outlineWidth1080 * scale * 10) / 10;
  const shadow = Math.round(a.shadowWidth1080 * scale * 10) / 10;
  const glow = Math.round((a.glowWidth1080 || 0) * scale * 10) / 10;
  const glowBlur = Math.round(Math.max(0.5, Math.min(8, glow * 0.5)) * 10) / 10;
  const padding = Math.round(a.backgroundPadding1080 * scale * 10) / 10;
  const glowEnabled = Boolean(a.glowEnabled && glow > 0 && (a.glowOpacity || 0) > 0);
  const side = Math.max(8, Math.round(width * (100 - a.maxWidthPct) / 200));
  // ASS anchors the line box. Shaped Khmer subscripts and their padded background
  // can overhang it (up to about a quarter of the font size in the Noto fixture).
  // Allow three blur widths for the visible halo, then a rounding pixel and a blank row.
  const decorationDepth = Math.max(
    outline + shadow,
    a.backgroundEnabled ? padding : 0,
    glowEnabled ? glow + 3 * glowBlur : 0,
  );
  const minimumBottom = Math.ceil(fontSize / 4 + decorationDepth) + 2;
  const bottom = Math.max(8, Math.round(height * a.positionBottomPct / 100), minimumBottom);
  const breakOffsets = captions.map((caption) => captionWordBreakOffsets(caption.text));
  const paintSpans = highlightWords ? captions.map((caption) => compileHighlightPlan(caption, 'measured-and-manual').spans) : undefined;
  // Fade and decorative layers repaint the same plain caption text many times. Cache
  // that pure break/escape result per cue and horizontal scale; spoken-word paint still takes the dynamic
  // path below because its inline color spans change with the active word.
  const repeatedPlainPaint = !highlightWords && (a.motionPreset !== 'none' || a.glowEnabled || a.backgroundEnabled);
  const plainTextCache = repeatedPlainPaint ? new Map<string, string>() : undefined;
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
  const plannedStates = planCaptionRenderStates(captions, highlightWords, a);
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
  const events = renderStates.filter((c) => c.key).flatMap((c) => {
    // Optional diagnostic attribution follows the actual compiled paint state.
    // It never becomes an ASS field or changes preview/export document bytes.
    stateCaptionIndices?.set(`${assTimestamp(c.atMs)},${assTimestamp(c.endMs)}`, c.key.split(',').map(Number));
    const motionScale = c.motionScale ?? 1;
    const baseAvailableWidth = width - side * 2;
    const scaledAvailableWidth = baseAvailableWidth > 0 ? Math.round(baseAvailableWidth * motionScale) : baseAvailableWidth;
    const softPopActive = motionScale < 0.999999 && baseAvailableWidth > 0 && scaledAvailableWidth > 0 && scaledAvailableWidth < baseAvailableWidth;
    const motionMarginL = softPopActive ? Math.floor((width - scaledAvailableWidth) / 2) : 0;
    const motionMarginR = softPopActive ? Math.ceil((width - scaledAvailableWidth) / 2) : 0;
    const motionAnchorX = a.alignment === 'left' ? side : a.alignment === 'right' ? width - side : width / 2;
    const motionAnchorY = height - bottom;
    const actualMotionScale = softPopActive ? scaledAvailableWidth / baseAvailableWidth : 1;
    const motionScalePct = Number((actualMotionScale * 100).toFixed(8));
    const cueOpacities = new Map((c.cueOpacities || []).map((cue) => [cue.captionIndex, cue.opacity]));
    const temporalPaint = c.cueOpacities !== undefined;
    const composeText = (layer: CaptionPaintLayer, forcedColor?: string) => c.key.split(',').map((key) => {
      const index = Number(key);
      const cacheKey = `${index}:${motionScalePct}`;
      let visible = plainTextCache?.get(cacheKey);
      if (visible === undefined) {
        visible = styledCaptionText(captions[index], index, breakOffsets[index], motionScalePct, a, paintSpans?.[index], c.activeWordOffsets, forcedColor);
        plainTextCache?.set(cacheKey, visible);
      }
      // The editor may request a separate white-on-black focus mask. Alpha changes
      // paint only, never font metrics or line layout; this document is never exported.
      const mask = visibilityMask ? (visibilityMask.has(index) ? '{\\alpha&H00&\\1c&HFFFFFF&\\3c&HFFFFFF&\\4c&HFFFFFF&}' : '{\\alpha&HFF&}') : '';
      // ASS overrides survive a \N line break. When temporal paint is active every
      // cue chunk therefore carries an explicit alpha, including full opacity, so
      // one cue can never inherit the previous cue's fade.
      const temporal = visibilityMask || !temporalPaint ? '' : temporalOpacityTag(layer, cueOpacities.get(index) ?? 1, a);
      return mask + temporal + visible;
    }).join('\\N');
    const defaultText = composeText('default', visibilityMask ? '#FFFFFF' : undefined);
    const requestedRisePixels = Math.max(0, Math.round((c.motionTranslateY1080 || 0) * scale));
    const motionMarginV = requestedRisePixels > 0 ? Math.max(minimumBottom, bottom - requestedRisePixels) : 0;
    // Scaling text without shrinking libass's available line width can reflow a
    // near-threshold caption. The proportional margin budget keeps the original
    // 100% line plan while \pos pins the saved alignment anchor/baseline. At 100%
    // no overrides are emitted, preserving the exact established rasterization.
    const geometryText = (text: string) => softPopActive
      ? `{\\pos(${motionAnchorX},${motionAnchorY})\\fscx${motionScalePct}\\fscy${motionScalePct}}${text}`
      : text;
    const event = (layer: number, name: string, text: string) => `Dialogue: ${layer},${assTimestamp(c.atMs)},${assTimestamp(c.endMs)},${name},,${motionMarginL},${motionMarginR},${motionMarginV},,${geometryText(text)}`;
    const output: string[] = [];
    let layer = 0;
    if (glowEnabled) {
      const glowText = composeText('glow', visibilityMask ? '#FFFFFF' : a.glowColor);
      // Review-focus documents measure caption geometry; decoration must not inflate
      // their bounds. The visible preview/export Glow alone receives libass blur.
      output.push(event(layer++, 'Glow', visibilityMask ? glowText : `{\\blur${glowBlur}}${glowText}`));
    }
    if (a.backgroundEnabled) output.push(event(layer++, 'Background', composeText('background', visibilityMask ? '#FFFFFF' : a.textColor)));
    output.push(event(layer, 'Default', defaultText));
    while (nextSample < samplePoints.length && samplePoints[nextSample].time < c.endMs) {
      const point = samplePoints[nextSample++];
      if (point.time >= c.atMs) {
        const samples = point.prior ? priorEvents : sampleEvents;
        samples[point.index] = retimePaint(output.join('\n'), 0, 1000);
      }
    }
    return output;
  });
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
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''");
}

export function buildAssCaptionFilter(assPath: string, fontDirectory: string) {
  return `ass=filename='${filterPath(assPath)}':fontsdir='${filterPath(fontDirectory)}':shaping=complex:alpha=1`;
}
