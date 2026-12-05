import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CaptionSegment } from '@kcs/shared';
import { reconcileDraftCaptionRows } from '../apps/web/src/caption-selection';
import {
  createStructureUndoOffer, planStructureUndo, structureUndoHoldDeadline, type CaptionStructureEdit,
} from '../apps/web/src/caption-structure-undo';

const ticket = { key: 'project-and-media' };
const selection = { anchor: 'c', end: 'c' };
const scope = { ticket, generation: 4, conflict: false, selection };

function caption(id: string, startMs: number): CaptionSegment {
  return { id, startMs, endMs: startMs + 400, text: 'one two three', confidence: 0.83,
    approved: true, textLocked: true, timingLocked: true, timingQuality: 'high', timingSource: 'stt',
    wordTiming: { version: 1, evidence: 2, text: 'one two three', basis: 'exact-word-basis', words: [
      { id: `${id}-one`, startOffset: 0, endOffset: 3, startMs, endMs: startMs + 160, source: 'aligned', method: 'kfa' },
      { id: `${id}-group`, startOffset: 4, endOffset: 13, startMs: startMs + 180, endMs: startMs + 400,
        source: 'manual', method: 'manual', members: [[4, 7], [8, 13]], needsReview: true },
    ] },
  };
}

const seeded = () => [caption('a', 100), caption('b', 600), caption('c', 1100), caption('d', 1600)];

function create(previous: CaptionSegment[], current: CaptionSegment[], edit: CaptionStructureEdit,
  overrides: Partial<Parameters<typeof createStructureUndoOffer>[0]> = {}) {
  return createStructureUndoOffer({ ...scope, id: 5, previous, current, edit,
    selectionAfter: selection, serverDurationMs: 3000, recoveryStored: true, ...overrides });
}

function replacement(kind: 'split' | 'merge') {
  const previous = seeded();
  const made = kind === 'split' ? [caption('half-1', 600), caption('half-2', 800)] : [caption('merged', 600)];
  const current = kind === 'split' ? [previous[0], ...made, ...previous.slice(2)] : [previous[0], ...made, previous[3]];
  const offer = create(previous, current, { kind, index: 1 });
  assert.ok(offer);
  return { previous, current, made, offer };
}

for (const [position, count, index] of [['first', 4, 0], ['middle', 4, 1], ['last', 4, 3], ['sole', 1, 0]] as const) {
  test(`remove and restore the ${position} row`, () => {
    const previous = seeded().slice(0, count);
    const current = previous.filter((_, i) => i !== index);
    const offer = create(previous, current, { kind: 'remove', index });
    assert.ok(offer);
    const result = planStructureUndo(current, offer, scope);
    assert.ok(result.ok);
    assert.deepEqual(reconcileDraftCaptionRows(current, result.next, true), previous);
    assert.equal(result.preferred, previous[index].id);
    assert.notEqual(result.next[index].wordTiming, previous[index].wordTiming);
  });
}

for (const kind of ['split', 'merge'] as const) {
  test(`${kind} restores exact IDs, flags, confidence and deeply cloned word timing`, () => {
    const { current, previous, offer, made } = replacement(kind);
    const result = planStructureUndo(current, offer, scope);
    assert.ok(result.ok);
    assert.deepEqual(reconcileDraftCaptionRows(current, result.next, true), previous);
    assert.notEqual(offer.before[0].wordTiming?.words, previous[1].wordTiming?.words);
    assert.notEqual(offer.after[0].wordTiming?.words, made[0].wordTiming?.words);
  });
}

test('reconciliation strips malformed marked timing from a surviving row during Undo', () => {
  const [removed, surviving] = seeded();
  surviving.wordTiming!.words[1].members = [[4, 13]];
  const current = [surviving];
  const offer = create([removed, surviving], current, { kind: 'remove', index: 0 });
  assert.ok(offer);
  const result = planStructureUndo(current, offer, scope);
  assert.ok(result.ok);
  assert.equal(result.next[1], surviving);
  const reconciled = reconcileDraftCaptionRows(current, result.next, true);
  assert.deepEqual(reconciled[0], removed);
  assert.equal(Object.hasOwn(reconciled[1], 'wordTiming'), false);
  const { wordTiming: _malformed, ...survivingFields } = surviving;
  assert.deepEqual(reconciled[1], survivingFields);
});

test('undo preserves unrelated edits, anchor wording changes, and a newer range selection', () => {
  const { previous, current, offer } = replacement('split');
  const changed = current.map((row) => row.id === 'a' ? { ...row, text: 'new anchor wording' }
    : row.id === 'd' ? { ...row, text: 'other changed row', startMs: 1700 } : row);
  const result = planStructureUndo(changed, offer, { ...scope, selection: { anchor: 'd', end: 'c' } });
  assert.ok(result.ok);
  assert.deepEqual(result.next, [changed[0], previous[1], previous[2], changed.at(-1)]);
  assert.equal(result.preferred, undefined);
});

test('Review selects a visible restored row, preserves a surviving selection, or uses the next queue', () => {
  const { current, offer } = replacement('split');
  const review = (queue: string[], selected = selection) => {
    const plan = planStructureUndo(current, offer, { ...scope, selection: selected, reviewQueue: () => queue });
    assert.ok(plan.ok);
    return plan.preferred;
  };
  assert.equal(review(['a', 'b', 'c']), 'b');
  assert.equal(review(['b', 'c', 'd'], { anchor: 'd', end: 'd' }), undefined);
  assert.equal(review(['a', 'b'], { anchor: 'half-1', end: 'half-1' }), 'a');
  assert.equal(review(['a', 'b'], { anchor: 'b', end: 'half-1' }), 'a');
  assert.equal(review(['a', 'c']), undefined);
  assert.equal(review([]), undefined);
});

test('split refuses an after row edit, including confidence and nested word evidence', () => {
  const { current, offer } = replacement('split');
  for (const mutate of [
    (row: CaptionSegment) => { row.text += ' changed'; },
    (row: CaptionSegment) => { row.confidence = 0.61; },
    (row: CaptionSegment) => { row.wordTiming!.words[1].members![0][0] = 5; },
    (row: CaptionSegment) => { row.approved = false; },
  ]) {
    const changed = structuredClone(current);
    mutate(changed[1]);
    assert.deepEqual(planStructureUndo(changed, offer, scope), { ok: false, reason: 'rows' });
  }
  const row = current[1];
  const reorderedFields = Object.fromEntries(Object.entries(row).reverse()) as unknown as CaptionSegment;
  assert.ok(planStructureUndo([current[0], reorderedFields, ...current.slice(2)], offer, scope).ok);
});

test('refuses reordered or noncontiguous rows, changed or missing anchors, and an occupied remove gap', () => {
  const { previous, current, offer } = replacement('split');
  const [left, first, second, right, last] = current;
  const removed = [previous[0], previous[2], previous[3]];
  const removeOffer = create(previous, removed, { kind: 'remove', index: 1 });
  const soleOffer = create([left], [], { kind: 'remove', index: 0 });
  assert.ok(removeOffer && soleOffer);
  assert.equal(planStructureUndo([left, second, first, right, last], offer, scope).ok, false);
  assert.equal(planStructureUndo([left, first, last, second, right], offer, scope).ok, false);
  assert.equal(planStructureUndo([{ ...left, endMs: 480 }, ...current.slice(1)], offer, scope).ok, false);
  assert.equal(planStructureUndo([left, first, second, last], offer, scope).ok, false);
  assert.equal(planStructureUndo([left, last, right], removeOffer, scope).ok, false);
  assert.equal(planStructureUndo([right], soleOffer, scope).ok, false);
});

test('refuses restored ID collisions and duplicate participating or anchor IDs', () => {
  const { previous, current, offer } = replacement('split');
  assert.equal(planStructureUndo([...current, previous[1]], offer, scope).ok, false);
  assert.equal(planStructureUndo([...current, current[1]], offer, scope).ok, false);
  assert.equal(planStructureUndo([...current, current[0]], offer, scope).ok, false);
  assert.deepEqual(planStructureUndo([...current, current[4]], offer, scope), { ok: false, reason: 'ids' });
  assert.equal(create([...previous, previous[1]], [...current, previous[1]], { kind: 'split', index: 1 }), null);
  assert.equal(create([...previous, previous[0]], [...current, previous[0]], { kind: 'split', index: 1 }), null);
  assert.equal(create(previous, [current[0], current[1], current[1], ...current.slice(3)], { kind: 'split', index: 1 }), null);
});

test('refuses an offer when unrelated legacy rows have duplicate ids', () => {
  const previous = [...seeded(), caption('d', 2100)];
  const current = previous.slice(1);
  assert.equal(create(previous, current, { kind: 'remove', index: 0 }), null);
});

test('rejects a different project ticket, replacement generation or conflict', () => {
  const { current, offer } = replacement('merge');
  for (const change of [{ ticket: { ...ticket } }, { generation: 5 }, { conflict: true }]) {
    assert.deepEqual(planStructureUndo(current, offer, { ...scope, ...change }), { ok: false, reason: 'scope' });
  }
});

test('offers require recoverable edits, no save conflict, and safe stored word ends when duration is known', () => {
  const { previous, current } = replacement('merge');
  const edit = { kind: 'merge', index: 1 } as const;
  assert.equal(create(previous, current, edit, { conflict: true }), null);
  assert.equal(create(previous, current, edit, { recoveryStored: false }), null);
  assert.equal(create(previous, current, edit, { serverDurationMs: 1499.75 }), null);
  for (const serverDurationMs of [1500, 0, -1, undefined, Number.NaN, Infinity]) {
    assert.ok(create(previous, current, edit, { serverDurationMs }));
  }
});

test('the first held edit sets one deadline through replacements and gaps until a save is enqueued or the project switches', () => {
  const first = structureUndoHoldDeadline(null, { type: 'offer', now: 500 });
  assert.equal(first, 10_500);
  // Dismissal and hover/focus pauses never change the retained save deadline.
  assert.equal(structureUndoHoldDeadline(first, { type: 'offer', now: 7500 }), first);
  assert.equal(structureUndoHoldDeadline(first, { type: 'offer', now: 11_000 }), first);
  for (const type of ['save-enqueued', 'project-switch'] as const) {
    const cleared = structureUndoHoldDeadline(first, { type });
    assert.equal(cleared, null);
    assert.equal(structureUndoHoldDeadline(cleared, { type: 'offer', now: 12_000 }), 22_000);
  }
});
