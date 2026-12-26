import { reconcileCaptionWordTiming, type CaptionSegment } from '@kcs/shared';

export function captionIndices(captions: CaptionSegment[]) {
  const indices = new Map<string, number>();
  captions.forEach((caption, index) => {
    if (!indices.has(caption.id)) indices.set(caption.id, index);
  });
  return indices;
}

/** Actions keyed by ID must defer to row controls when the ID is ambiguous. */
export function repeatedCaptionIds(captions: readonly CaptionSegment[], index: ReadonlyMap<string, unknown>) {
  const duplicate = new Set<string>();
  if (index.size < captions.length) {
    const seen = new Set<string>();
    for (const { id } of captions) {
      if (seen.has(id)) duplicate.add(id);
      seen.add(id);
    }
  }
  return duplicate;
}

/** Legacy IDs can name several cues. Row edits keep their original index until
 * timing is sorted. Structure edits already prepare their resulting word tracks. */
export function reconcileDraftCaptionRows(previous: CaptionSegment[], next: CaptionSegment[], structureChanged: boolean) {
  const unique = new Map<string, CaptionSegment | null>();
  for (const row of previous) unique.set(row.id, unique.has(row.id) ? null : row);
  return next.map((row, index) => {
    let before = unique.get(row.id);
    if (before === null) before = !structureChanged && previous[index]?.id === row.id ? previous[index] : row;
    return before ? reconcileCaptionWordTiming(before, row) : row;
  });
}

// Prefix maxima find the first cue whose end is past the clock, including
// nested overlaps. Older unsorted projects retain their array-order authority.
export function captionClockIndex(captions: CaptionSegment[]) {
  const ends = new Float64Array(captions.length);
  let chronological = true;
  for (let i = 0; i < captions.length; i++) {
    if (i && captions[i].startMs < captions[i - 1].startMs) chronological = false;
    ends[i] = Math.max(i ? ends[i - 1] : -Infinity, captions[i].endMs);
  }
  return (timeMs: number) => {
    let low = 0, high = ends.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (ends[mid] > timeMs) high = mid; else low = mid + 1;
    }
    const cue = captions[low];
    const active = cue && cue.startMs <= timeMs ? cue : chronological ? null
      : captions.find(caption => caption.startMs <= timeMs && timeMs < caption.endMs) ?? null;
    return { active, fallback: Math.min(low, captions.length - 1) };
  };
}

export function selectedCaptionRange(captions: CaptionSegment[], first: number, last: number) {
  const selected = captions.length ? captions.slice(Math.min(first, last), Math.max(first, last) + 1) : [];
  return {
    ids: selected.map((caption) => caption.id),
    captions: selected,
    startMs: selected[0]?.startMs || 0,
    endMs: selected.at(-1)?.endMs || 0,
  };
}
