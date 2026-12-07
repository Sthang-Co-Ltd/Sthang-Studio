import { hydrateCaptionWordTimings, type CaptionProject, type CaptionSegment } from '@kcs/shared';
import { sameTimingRevision } from './timing-edit';

export function mergePublishedWordHighlightBatch(
  captions: CaptionSegment[],
  published: CaptionSegment[],
  applied: Array<{ before: CaptionSegment; after: CaptionSegment }>,
): CaptionSegment[] {
  if (!applied.length) return captions;
  const publishedById = new Map(published.map((caption) => [caption.id, caption]));
  const changeById = new Map(applied.map((change) => [change.before.id, change]));
  let changed = false;
  const next = captions.map((caption) => {
    const change = changeById.get(caption.id);
    const serverCaption = publishedById.get(caption.id);
    if (!change || !serverCaption || !sameTimingRevision(caption, change.before)) return caption;

    const merged = { ...caption } as CaptionSegment;
    if (Object.prototype.hasOwnProperty.call(serverCaption, 'wordTiming') && serverCaption.wordTiming !== undefined) merged.wordTiming = serverCaption.wordTiming;
    else delete merged.wordTiming;
    changed = true;
    return merged;
  });
  return changed ? next : captions;
}

/** A partial acknowledgement can advance a retained draft's save basis only
 * when the complete response equals the prior basis plus these owned fields.
 * Never derive untouched fields from the response we are trying to validate. */
export function wordHighlightBatchSaveBasis(
  basis: CaptionProject | null,
  applied: Array<{ before: CaptionSegment; after: CaptionSegment }>,
): CaptionProject | null {
  if (!basis || !applied.length) return null;
  const normalized = hydrateCaptionWordTimings(basis);
  const byId = new Map(normalized.captions.map((caption) => [caption.id, caption]));
  if (byId.size !== normalized.captions.length) return null;
  const targets = new Set<string>();
  for (const { before, after } of applied) {
    const current = byId.get(before.id);
    if (targets.has(before.id) || before.id !== after.id || current?.timingLocked
      || !sameTimingRevision(current, before)) return null;
    targets.add(before.id);
  }
  return {
    ...normalized,
    captions: mergePublishedWordHighlightBatch(normalized.captions, applied.map(({ after }) => after), applied),
  };
}
