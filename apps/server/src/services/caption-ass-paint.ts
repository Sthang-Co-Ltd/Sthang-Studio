import {
  captionWordBreakOffsets, resolveCaptionMotionGeometry,
  type CaptionAppearance, type CaptionRenderState, type CaptionSegment, type PaintSpan,
} from '@kcs/shared';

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

function colorTag(hex: string) {
  return `{\\1c&H${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}&}`;
}

function alpha(opacity: number) {
  const bounded = Math.max(0, Math.min(1, opacity));
  return `&H${Math.round((1 - bounded) * 255).toString(16).toUpperCase().padStart(2, '0')}&`;
}

interface Layers {
  foreground: string;
  background: string;
  glow: string;
}

function opacityTags(opacity: number, appearance: CaptionAppearance): Layers {
  const fill = alpha(opacity);
  // Lower layers keep transparent glyph fills even during a fade.
  const edge = (strength: number) => `{\\1a&HFF&\\3a${alpha(strength * opacity)}\\4a&HFF&}`;
  return {
    foreground: `{\\1a${fill}\\3a${fill}\\4a${alpha(0.88 * opacity)}}`,
    background: edge(appearance.backgroundOpacity),
    glow: edge(appearance.glowOpacity || 0),
  };
}

function wordsByCue(words: CaptionRenderState['activeWordOffsets']) {
  if (!words?.length) return;
  const byCue = new Map<number, string[]>();
  for (const { captionIndex, startOffset, endOffset } of words) {
    const key = `${startOffset}:${endOffset}`;
    const keys = byCue.get(captionIndex);
    if (keys) keys.push(key);
    else byCue.set(captionIndex, [key]);
  }
  return byCue;
}

/** Sort in original UTF-16 offsets before escaping. A shared boundary inserts
 * the break first, then resets the old word's color before starting the next. */
function prepareCue(text: string, spans: readonly PaintSpan[],
  colors: { base: string; highlight: string; glow: string }, glowEnabled: boolean) {
  const breaks = captionWordBreakOffsets(text);
  const tags: { at: number; order: number; word?: string }[] = breaks.map((at) => ({ at, order: 0 }));
  for (const { startOffset, endOffset } of spans) {
    tags.push(
      { at: startOffset, order: 2, word: `${startOffset}:${endOffset}` },
      { at: endOffset, order: 1 },
    );
  }
  tags.sort((left, right) => left.at - right.at || left.order - right.order);
  let cursor = 0;
  const parts = tags.map(({ at, order, word }) => {
    const literal = escapeAssText(text.slice(cursor, at));
    cursor = at;
    return { literal, lineBreak: order === 0, word };
  });
  const tail = escapeAssText(text.slice(cursor));

  function format(scale: number, base: string, active?: readonly string[]) {
    // An ordinary space of zero width gives libass a break opportunity.
    // Restore the current Soft Pop scale after it.
    const space = `{\\fscx0} {\\fscx${scale}}`;
    let output = '';
    for (const part of parts) {
      const highlighted = part.word && active?.includes(part.word);
      output += part.literal + (part.lineBreak ? space : highlighted ? colors.highlight : base);
    }
    return output + tail;
  }

  // Keep just the current scale and most recent highlight for this cue.
  // Fading changes alpha independently of the escaped, colored text.
  let lastScale: number | undefined;
  let lastWords: string | undefined;
  let background = '', glow = '', highlighted = '';
  return (scalePct: number, active?: readonly string[]): Layers => {
    const scale = breaks.length ? scalePct : 100;
    if (lastScale !== scale) {
      lastScale = scale;
      lastWords = undefined;
      background = format(scale, colors.base);
      glow = glowEnabled && spans.length && colors.glow !== colors.base
        ? format(scale, colors.glow) : background;
    }
    if (!active || colors.highlight === colors.base) return { foreground: background, background, glow };
    const key = active.join(',');
    if (lastWords !== key) {
      highlighted = format(scale, colors.base, active);
      lastWords = key;
    }
    return { foreground: highlighted, background, glow };
  };
}

interface AssPaintOptions {
  captions: CaptionSegment[];
  paintSpans?: readonly (readonly PaintSpan[])[];
  appearance: CaptionAppearance;
  width: number;
  height: number;
  glowEnabled: boolean;
  glowBlur: number;
  visibilityMask?: ReadonlySet<number>;
}

export function createAssStateComposer({
  captions, paintSpans, appearance, width, height, glowEnabled, glowBlur, visibilityMask,
}: AssPaintOptions) {
  const neutral = resolveCaptionMotionGeometry(appearance, width, height, {});
  const colors = {
    highlight: colorTag(visibilityMask ? '#FFFFFF' : appearance.highlightColor || appearance.textColor),
    base: colorTag(visibilityMask ? '#FFFFFF' : appearance.textColor),
    glow: colorTag(visibilityMask ? '#FFFFFF' : appearance.glowColor || appearance.textColor),
  };
  const blur = visibilityMask ? '' : `{\\blur${glowBlur}}`;
  const cues = new Array<ReturnType<typeof prepareCue>>(captions.length);
  // The timeline quantizes fades to 16 levels. Tags depend on this document's appearance.
  const fades = new Map<number, Layers>();

  return (state: CaptionRenderState, indices: readonly number[], times: string) => {
    const geometry = state.motionTranslateY1080 || (state.motionScale ?? 1) !== 1
      ? resolveCaptionMotionGeometry(appearance, width, height, state) : neutral;
    const { softPopActive, scalePct, anchorX, anchorY, marginL, marginR, marginV } = geometry;
    const position = softPopActive ? `{\\pos(${anchorX},${anchorY})\\fscx${scalePct}\\fscy${scalePct}}` : '';
    const words = visibilityMask ? undefined : wordsByCue(state.activeWordOffsets);
    const opacities = !visibilityMask && state.cueOpacities
      ? new Map(state.cueOpacities.map((cue) => [cue.captionIndex, cue.opacity])) : undefined;
    let foreground = '', background = '', glow = '';
    let separator = '';
    for (const index of indices) {
      const paint = cues[index] ??= prepareCue(captions[index].text, paintSpans?.[index] ?? [], colors, glowEnabled);
      const text = paint(scalePct, words?.get(index));
      // ASS overrides survive \N. Repeat alpha on every cue, including full opacity.
      let tags: Layers | undefined;
      if (opacities) {
        const opacity = opacities.get(index) ?? 1;
        tags = fades.get(opacity);
        if (!tags) {
          tags = opacityTags(opacity, appearance);
          fades.set(opacity, tags);
        }
      }
      const mask = visibilityMask
        ? visibilityMask.has(index) ? '{\\alpha&H00&\\1c&HFFFFFF&\\3c&HFFFFFF&\\4c&HFFFFFF&}' : '{\\alpha&HFF&}'
        : '';
      foreground += separator + (tags?.foreground ?? mask) + text.foreground;
      if (appearance.backgroundEnabled) background += separator + (tags?.background ?? mask) + text.background;
      if (glowEnabled) glow += separator + (tags?.glow ?? mask) + text.glow;
      separator = '\\N';
    }

    const layout = `,,${marginL},${marginR},${marginV},,${position}`;
    const lines: string[] = [];
    // Review-focus masks measure geometry, so never blur them.
    if (glowEnabled) lines.push(`Dialogue: ${lines.length},${times},Glow${layout}${blur}${glow}`);
    if (appearance.backgroundEnabled) lines.push(`Dialogue: ${lines.length},${times},Background${layout}${background}`);
    lines.push(`Dialogue: ${lines.length},${times},Default${layout}${foreground}`);
    return lines.join('\n');
  };
}
