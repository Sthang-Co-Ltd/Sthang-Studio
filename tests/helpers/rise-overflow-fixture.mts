import assert from 'node:assert/strict';
import type { CaptionAppearance, CaptionSegment } from '@kcs/shared';
import { CaptionOverflowError } from '../../apps/server/src/services/caption-overflow.js';
import { parseCaptionPreviewInput, renderCaptionPreview } from '../../apps/server/src/services/caption-preview.js';
import type { CaptionPreviewCapabilities } from '../../apps/server/src/services/video-export.js';

export const isCaptionPaintOverflow = (error: unknown) =>
  error instanceof CaptionOverflowError && error.code === 'CAPTION_OVERFLOW' && error.kind === 'overflow';

export async function findRiseOverflowFixture(
  appearance: CaptionAppearance,
  cue: CaptionSegment,
  capabilities: CaptionPreviewCapabilities,
) {
  // Use ordinary exact native requests outside the cache scopes under test.
  async function fitsExactly(caption: CaptionSegment, candidate: CaptionAppearance, motionPreset: 'none' | 'rise') {
    try {
      const result = await renderCaptionPreview(parseCaptionPreviewInput({
        captions: [caption], timesMs: [caption.startMs], resolution: 'source', focusIndices: [0], paint: 'exact',
        appearance: { ...candidate, motionPreset },
      }), capabilities);
      assert.ok(result.frames[0]?.bounds);
      return true;
    } catch (error) {
      if (isCaptionPaintOverflow(error)) return false;
      throw error;
    }
  }

  // Combining marks extend below the line box by a font-dependent amount.
  const preferredCount = process.platform === 'win32' ? 3 : 4;
  const markCounts = new Set([preferredCount, 4, 3, 2, 5, 6]);
  for (const positionBottomPct of [4, 3, 5, 6, 7, 8]) {
    const candidate = { ...appearance, positionBottomPct };
    for (const markCount of markCounts) {
      const caption = { ...cue, text: 'g' + '\u0329'.repeat(markCount) };
      if (await fitsExactly(caption, candidate, 'none') && !await fitsExactly(caption, candidate, 'rise')) {
        return { captions: [caption], appearance: candidate };
      }
    }
  }
  const { displayWidth, displayHeight } = capabilities.source;
  assert.fail(`No fixture fit without Motion and overflowed with exact Rise (${appearance.fontFamily}, ${displayWidth}x${displayHeight}).`);
}
