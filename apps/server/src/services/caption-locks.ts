import { reconcileCaptionWordTiming, segmentKhmerWords, type CaptionSegment, type TimedToken } from '@kcs/shared';
import { nanoid } from 'nanoid';
import { TimeRangeIndex } from './time-range-index.js';
import { joinTokens, normalizeKhmerDisplayText } from './tokenizer.js';

function overlapMs(a: Pick<CaptionSegment, 'startMs' | 'endMs'>, b: Pick<CaptionSegment, 'startMs' | 'endMs'>) {
  return Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));
}

function center(caption: Pick<CaptionSegment, 'startMs' | 'endMs'>) {
  return (caption.startMs + caption.endMs) / 2;
}

function joinTexts(captions: CaptionSegment[]) {
  return normalizeKhmerDisplayText(captions.map((caption) => caption.text.trim()).filter(Boolean).join(' '));
}

function sameTiming(a: CaptionSegment, startMs: number, endMs: number) {
  return Math.abs(a.startMs - startMs) <= 1 && Math.abs(a.endMs - endMs) <= 1;
}

/**
 * Reinsert reviewed locks after an automatic caption operation.
 *
 * Generated blocks that overlap a lock are assigned exactly once to the most
 * relevant lock. This is intentionally computed against the original generated
 * list—not a progressively-mutated output—so adjacent locked captions can never
 * consume or overwrite one another. When a generated block ambiguously spans
 * multiple locks, the protected caption is kept unchanged rather than guessing.
 */
export function preserveCaptionLocks(existing: CaptionSegment[], generated: CaptionSegment[]) {
  const locks = existing
    .filter((caption) => caption.textLocked || caption.timingLocked)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (!locks.length) return generated;

  const lockTimes = new TimeRangeIndex(locks);
  const assignments = new Map<string, CaptionSegment[]>();
  const ambiguousLocks = new Set<string>();
  const consumedGeneratedIds = new Set<string>();
  for (const lock of locks) assignments.set(lock.id, []);

  for (const candidate of generated) {
    const overlapping = lockTimes.candidates(candidate.startMs, candidate.endMs)
      .map((lock) => ({ lock, overlap: overlapMs(lock, candidate) }))
      .filter(({ lock, overlap }) => {
        const shorter = Math.min(candidate.endMs - candidate.startMs, lock.endMs - lock.startMs);
        return overlap > 0 && (overlap === shorter || overlap >= Math.max(40, shorter * 0.12));
      })
      .sort((a, b) => b.overlap - a.overlap || Math.abs(center(a.lock) - center(candidate)) - Math.abs(center(b.lock) - center(candidate)));
    if (!overlapping.length) continue;

    const winner = overlapping[0].lock;
    assignments.get(winner.id)!.push(candidate);
    consumedGeneratedIds.add(candidate.id);

    // A regrouped block can straddle multiple reviewed captions. In that case
    // keeping the reviewed block unchanged is safer than copying combined text
    // or a wide time range into only one of them.
    if (overlapping.length > 1) {
      for (const item of overlapping) ambiguousLocks.add(item.lock.id);
    }
  }

  const protectedBlocks = locks.map((lock) => {
    const matches = assignments.get(lock.id) || [];
    const ambiguous = ambiguousLocks.has(lock.id);
    const generatedStart = matches.length ? Math.min(...matches.map((caption) => caption.startMs)) : lock.startMs;
    const generatedEnd = matches.length ? Math.max(...matches.map((caption) => caption.endMs)) : lock.endMs;
    const generatedText = matches.length ? joinTexts(matches) : lock.text;

    const nextStart = lock.timingLocked || ambiguous || !matches.length ? lock.startMs : generatedStart;
    const nextEnd = lock.timingLocked || ambiguous || !matches.length ? lock.endMs : generatedEnd;
    const nextText = lock.textLocked || ambiguous || !matches.length ? lock.text : generatedText;
    const textUnchanged = normalizeKhmerDisplayText(nextText) === normalizeKhmerDisplayText(lock.text);
    const timingUnchanged = sameTiming(lock, nextStart, nextEnd);
    const matchingWordTiming = !lock.timingLocked && !ambiguous && matches.length === 1 && matches[0].text === nextText
      ? matches[0].wordTiming
      : lock.wordTiming;

    const nextCaption = {
      ...lock,
      startMs: nextStart,
      endMs: nextEnd,
      text: nextText,
      wordTiming: matchingWordTiming,
      timingSource: lock.timingLocked || ambiguous || !matches.length
        ? lock.timingSource || 'manual'
        : matches[0]?.timingSource || lock.timingSource,
      timingQuality: lock.timingLocked || ambiguous || !matches.length
        ? lock.timingQuality || 'medium'
        : matches[0]?.timingQuality || lock.timingQuality,
      approved: Boolean(lock.approved && textUnchanged && timingUnchanged),
    } satisfies CaptionSegment;
    return reconcileCaptionWordTiming(lock, nextCaption);
  });

  return [
    ...generated.filter((caption) => !consumedGeneratedIds.has(caption.id)),
    ...protectedBlocks,
  ].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

/** Partition boundary cues using the same word midpoints as transcript replacement. */
export function partitionCaptionRange(captions: CaptionSegment[], tokens: TimedToken[], startMs: number, endMs: number) {
  const inside: CaptionSegment[] = [];
  const outside: CaptionSegment[] = [];
  const midpoint = (word: TimedToken) => (word.startMs + word.endMs) / 2;
  for (const cue of captions) {
    if (cue.endMs <= startMs || cue.startMs >= endMs) {
      outside.push(cue);
    } else if (cue.textLocked || cue.timingLocked || (cue.startMs >= startMs && cue.endMs <= endMs)) {
      inside.push(cue);
    } else {
      const words = tokens.filter((word) => midpoint(word) >= cue.startMs && midpoint(word) < cue.endMs);
      if (!words.length || normalizeKhmerDisplayText(joinTokens(words)) !== normalizeKhmerDisplayText(cue.text)) {
        throw new Error('Select the entire boundary caption. Its saved wording cannot be split safely at this time.');
      }
      const part = (group: TimedToken[], start: number, end: number, selected: boolean) => {
        if (!group.length) return;
        const next = { ...cue, id: selected ? cue.id : nanoid(8), text: joinTokens(group), startMs: start, endMs: end };
        (selected ? inside : outside).push(reconcileCaptionWordTiming(cue, next));
      };
      part(words.filter((word) => midpoint(word) < startMs), cue.startMs, startMs, false);
      part(words.filter((word) => midpoint(word) >= startMs && midpoint(word) <= endMs),
        Math.max(startMs, cue.startMs), Math.min(endMs, cue.endMs), true);
      part(words.filter((word) => midpoint(word) > endMs), endMs, cue.endMs, false);
    }
  }
  return { inside, outside };
}

// Slice the actual wording at word starts so leading quotes, punctuation-only
// edits and symbols survive redistribution, including within Khmer text.
function wordingTokens(text: string) {
  const clean = text.trim();
  if (!clean) return [];
  const wordPieces = segmentKhmerWords(clean).filter((piece) => piece.isWordLike);
  if (!wordPieces.length) return [{ text: clean, spaceBefore: false }];
  const starts = wordPieces.map((piece, i) => {
    if (i === 0) return 0;
    const previous = wordPieces[i - 1];
    const gapStart = previous.index + previous.segment.length;
    const gap = clean.slice(gapStart, piece.index);
    const prefix = gap.match(/[\p{Ps}\p{Pi}\p{Sc}+\-−"'“‘]+$/u)?.[0];
    if (!prefix) return piece.index;
    const start = piece.index - prefix.length;
    // An opening quote/bracket or currency symbol can sit immediately after a
    // prior word. Treat ambiguous straight quotes/signs as prefixes only
    // after whitespace (don't split contractions and hyphenated words).
    return /[\p{Ps}\p{Pi}\p{Sc}]/u.test(prefix[0]) || /\s/u.test(clean[start - 1])
      ? start : piece.index;
  });
  return starts.map((start, i) => ({
    text: clean.slice(start, starts[i + 1]).trimEnd(),
    spaceBefore: start > 0 && /\s/u.test(clean[start - 1]),
  }));
}

/** Wording is a whole-range edit. Locked text acts as an anchor when present in the edit. */
export function distributeCaptionWording(text: string, slots: CaptionSegment[]) {
  const tokens = wordingTokens(text);
  const result: CaptionSegment[] = [];
  const distribute = (words: typeof tokens, targets: CaptionSegment[]) => {
    const editable = targets.filter((slot) => !slot.textLocked);
    const duration = editable.reduce((sum, slot) => sum + Math.max(1, slot.endMs - slot.startMs), 0);
    let remainingLocks = editable.filter((slot) => slot.timingLocked).length;
    if (words.length < remainingLocks) throw new Error('Unlock a caption time before removing all wording from its slot.');
    let elapsed = 0;
    let used = 0;
    for (const slot of targets) {
      if (slot.textLocked) { result.push(slot); continue; }
      elapsed += Math.max(1, slot.endMs - slot.startMs);
      if (slot.timingLocked) remainingLocks--;
      const end = Math.min(words.length - remainingLocks, Math.max(used + 1, Math.round(words.length * elapsed / duration)));
      const wording = joinTokens(words.slice(used, end));
      used = end;
      if (wording) result.push(reconcileCaptionWordTiming(slot, { ...slot, text: wording, approved: false }));
    }
  };
  // If an edit puts extra words on the other side of an end lock, the
  // neighbouring editable slots still own those words.
  const groups: Array<{ words: typeof tokens; slots: CaptionSegment[] }> = [];
  let firstSlot = 0;
  let firstWord = 0;
  for (const [index, slot] of slots.entries()) {
    if (!slot.textLocked) continue;
    const locked = wordingTokens(slot.text);
    const matchesAt = (_: typeof tokens[number], i: number) =>
      i >= firstWord && locked.every((word, j) => tokens[i + j]?.text === word.text);
    const match = locked.length ? tokens.findIndex(matchesAt) : -1;
    if (match < 0) continue;
    if (tokens.findIndex((word, i) => i > match && matchesAt(word, i)) >= 0) {
      // If the supplied wording already follows the slot boundaries, preserve
      // each occurrence instead of resolving it from the flattened text.
      if (slots.map((cue) => cue.text.trim()).filter(Boolean).join(' ') === text.trim()) {
        return slots.filter((cue) => cue.textLocked || cue.timingLocked || cue.text.trim())
          .map((cue) => cue.textLocked ? cue : { ...cue, approved: false });
      }
      throw new Error('Repeated wording makes a caption text lock ambiguous. Select a smaller range or unlock the caption before applying this edit.');
    }
    const preceding = slots.slice(firstSlot, index);
    groups.push({ words: tokens.slice(firstWord, match), slots: preceding }, { words: [], slots: [slot] });
    firstWord = match + locked.length;
    firstSlot = index + 1;
  }
  groups.push({ words: tokens.slice(firstWord), slots: slots.slice(firstSlot) });
  const needsSharedSlots = groups.some(({ words, slots }) => (words.length > 0 && slots.every((slot) => slot.textLocked))
    || words.length < slots.filter((slot) => slot.timingLocked && !slot.textLocked).length);
  if (needsSharedSlots) {
    if (slots.every((slot) => slot.textLocked)) throw new Error('Unlock a caption before applying new wording to this range.');
    distribute(groups.flatMap((group) => group.words), slots);
  } else {
    for (const group of groups) distribute(group.words, group.slots);
  }
  return result;
}
