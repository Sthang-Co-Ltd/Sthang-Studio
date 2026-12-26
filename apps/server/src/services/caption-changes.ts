import type { CaptionSegment } from '@kcs/shared';

/** A correction or approval may only be attributed to one row. Legacy
 * projects can repeat IDs. Null means ambiguous, undefined means new. */
export function previousCaptionsById(before: readonly CaptionSegment[], after: readonly CaptionSegment[]) {
  const previous = new Map<string, CaptionSegment | null>();
  for (const caption of before) {
    previous.set(caption.id, previous.has(caption.id) ? null : caption);
  }
  const seen = new Set<string>();
  for (const { id } of after) {
    if (seen.has(id)) previous.set(id, null);
    seen.add(id);
  }
  return previous;
}
