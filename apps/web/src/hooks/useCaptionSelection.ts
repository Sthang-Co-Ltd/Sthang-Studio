import { useMemo } from 'react';
import type { CaptionSegment } from '@kcs/shared';
import { captionIndices, captionClockIndex, selectedCaptionRange } from '../caption-selection';

/** A clock tick must not allocate a new explicit selection or invalidate its consumers. */
export function useCaptionSelection(captions: CaptionSegment[], anchor: string | null, end: string | null, timeMs: number) {
  const indices = useMemo(() => captionIndices(captions), [captions]);
  const anchorIndex = anchor === null ? undefined : indices.get(anchor);
  const lookup = useMemo(() => captionClockIndex(captions), [captions]);
  const { active, fallback } = useMemo(() => lookup(timeMs), [lookup, timeMs]);
  const first = anchorIndex ?? fallback;
  const last = (end === null ? undefined : indices.get(end)) ?? first;
  const selection = useMemo(() => {
    const range = selectedCaptionRange(captions, first, last);
    return { ...range, idSet: new Set(range.ids) };
  }, [captions, first, last]);
  return { active, selection, indices };
}
