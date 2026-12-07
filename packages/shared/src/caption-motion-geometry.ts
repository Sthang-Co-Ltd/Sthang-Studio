import type { CaptionRenderState } from './caption-layout.js';
import type { CaptionAppearance } from './caption-settings.js';

export interface CaptionMotionGeometry {
  risePixels: number;
  scale: number;
  scalePct: number;
  softPopActive: boolean;
  anchorX: number;
  anchorY: number;
  marginL: number;
  marginR: number;
  marginV: number;
}

/** Shared ASS style metrics and the bottom limit used by Rise. */
export function resolveCaptionLayoutMetrics(appearance: CaptionAppearance, width: number, height: number) {
  const scale = height / 1080;
  const fontSize = Math.round(appearance.fontSize1080 * scale * 10) / 10;
  const outline = Math.round(appearance.outlineWidth1080 * scale * 10) / 10;
  const shadow = Math.round(appearance.shadowWidth1080 * scale * 10) / 10;
  const glow = Math.round((appearance.glowWidth1080 || 0) * scale * 10) / 10;
  const glowBlur = Math.round(Math.max(0.5, Math.min(8, glow * 0.5)) * 10) / 10;
  const padding = Math.round(appearance.backgroundPadding1080 * scale * 10) / 10;
  const glowEnabled = Boolean(appearance.glowEnabled && glow > 0 && (appearance.glowOpacity || 0) > 0);
  const side = Math.max(8, Math.round(width * (100 - appearance.maxWidthPct) / 200));
  // Shaped Khmer and padded backgrounds can overhang the ASS line box.
  // Reserve three blur widths for a visible halo, then a rounding pixel and a blank row.
  const decorationDepth = Math.max(
    outline + shadow,
    appearance.backgroundEnabled ? padding : 0,
    glowEnabled ? glow + 3 * glowBlur : 0,
  );
  const minimumBottom = Math.ceil(fontSize / 4 + decorationDepth) + 2;
  const bottom = Math.max(8, Math.round(height * appearance.positionBottomPct / 100), minimumBottom);
  return { fontSize, outline, shadow, glow, glowBlur, padding, glowEnabled, side, minimumBottom, bottom };
}

export function resolveCaptionMotionGeometry(
  appearance: CaptionAppearance,
  width: number,
  height: number,
  state: Pick<CaptionRenderState, 'motionTranslateY1080' | 'motionScale'>,
): CaptionMotionGeometry {
  const { side, bottom, minimumBottom } = resolveCaptionLayoutMetrics(appearance, width, height);
  const requestedRisePixels = Math.max(0, Math.round((state.motionTranslateY1080 || 0) * (height / 1080)));
  const marginV = requestedRisePixels > 0 ? Math.max(minimumBottom, bottom - requestedRisePixels) : 0;

  // Scale the available line width alongside the text so libass preserves wrapping.
  // The saved alignment anchor stays fixed through the entrance.
  const motionScale = state.motionScale ?? 1;
  const baseAvailableWidth = width - side * 2;
  const scaledAvailableWidth = baseAvailableWidth > 0 ? Math.round(baseAvailableWidth * motionScale) : baseAvailableWidth;
  const softPopActive = motionScale < 0.999999 && baseAvailableWidth > 0 && scaledAvailableWidth > 0 && scaledAvailableWidth < baseAvailableWidth;
  const scale = softPopActive ? scaledAvailableWidth / baseAvailableWidth : 1;
  return {
    risePixels: requestedRisePixels > 0 ? bottom - marginV : 0,
    scale,
    scalePct: Number((scale * 100).toFixed(8)),
    softPopActive,
    anchorX: appearance.alignment === 'left' ? side : appearance.alignment === 'right' ? width - side : width / 2,
    anchorY: height - bottom,
    marginL: softPopActive ? Math.floor((width - scaledAvailableWidth) / 2) : 0,
    marginR: softPopActive ? Math.ceil((width - scaledAvailableWidth) / 2) : 0,
    marginV,
  };
}
