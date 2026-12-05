import type { CaptionSegment } from '@kcs/shared';
import type { CaptionSelectionEndpoints } from './caption-selection-validity';
import type { ProjectTicket } from './project-scope';

export interface CaptionStructureEdit {
  kind: 'remove' | 'split' | 'merge';
  index: number;
}

type Anchor = Pick<CaptionSegment, 'id' | 'startMs' | 'endMs'> | 'list-start' | 'list-end';

interface StructureScope {
  ticket: ProjectTicket;
  generation: number;
  conflict: boolean;
}

export interface StructureUndoOffer extends CaptionStructureEdit {
  id: number;
  ticket: ProjectTicket;
  generation: number;
  before: CaptionSegment[];
  after: CaptionSegment[];
  left: Anchor;
  right: Anchor;
  restoreId: string;
  selectionAfter: CaptionSelectionEndpoints;
}

function indexRows(rows: readonly CaptionSegment[]) {
  const indices = new Map<string, number | null>();
  rows.forEach(({ id }, index) => indices.set(id, indices.has(id) ? null : index));
  return indices;
}

function rowAnchor(row: CaptionSegment | undefined, edge: 'list-start' | 'list-end'): Anchor {
  if (!row) return edge;
  const { id, startMs, endMs } = row;
  return { id, startMs, endMs };
}

export function createStructureUndoOffer({
  id, edit, previous, current, ticket, generation, conflict, selectionAfter, recoveryStored, serverDurationMs,
}: StructureScope & {
  id: number;
  edit: CaptionStructureEdit;
  previous: readonly CaptionSegment[];
  current: readonly CaptionSegment[];
  selectionAfter: CaptionSelectionEndpoints;
  recoveryStored: boolean;
  serverDurationMs?: number;
}): StructureUndoOffer | null {
  if (conflict || !recoveryStored) return null;
  const { kind, index } = edit;
  const beforeCount = kind === 'merge' ? 2 : 1;
  const afterCount = kind === 'remove' ? 0 : kind === 'split' ? 2 : 1;
  if (index < 0 || index + beforeCount > previous.length
    || current.length !== previous.length - beforeCount + afterCount) return null;

  const before = previous.slice(index, index + beforeCount);
  const after = current.slice(index, index + afterCount);
  if (serverDurationMs !== undefined && Number.isFinite(serverDurationMs) && serverDurationMs > 0
    && before.some((row) => row.wordTiming?.words.some(({ endMs }) => endMs !== null && endMs > serverDurationMs))) return null;

  const left = rowAnchor(previous[index - 1], 'list-start');
  const right = rowAnchor(previous[index + beforeCount], 'list-end');
  const previousIndices = indexRows(previous);
  const currentIndices = indexRows(current);
  if (currentIndices.size !== current.length
    || before.some(({ id }) => previousIndices.get(id) === null || currentIndices.has(id))
    || after.some(({ id }) => currentIndices.get(id) === null || previousIndices.has(id))
    || ![left, right].every((anchor) => typeof anchor === 'string'
      || (previousIndices.get(anchor.id) !== null && currentIndices.get(anchor.id) != null))) return null;

  return { ...edit, id, ticket, generation, before: structuredClone(before), after: structuredClone(after),
    left, right, restoreId: before[0].id, selectionAfter: { ...selectionAfter } };
}

function persistedFieldsEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((item, index) => persistedFieldsEqual(item, right[index]));
  }
  const fields = Object.entries(left).filter(([, value]) => value !== undefined);
  const other = right as Record<string, unknown>;
  return fields.length === Object.values(other).filter((value) => value !== undefined).length
    && fields.every(([key, value]) => Object.hasOwn(other, key) && persistedFieldsEqual(value, other[key]));
}

function anchorIndex(anchor: Anchor, rows: readonly CaptionSegment[], indices: Map<string, number | null>) {
  if (anchor === 'list-start') return -1;
  if (anchor === 'list-end') return rows.length;
  const index = indices.get(anchor.id);
  if (index == null) return null;
  const row = rows[index];
  return row.startMs === anchor.startMs && row.endMs === anchor.endMs ? index : null;
}

export function planStructureUndo(current: readonly CaptionSegment[], offer: StructureUndoOffer, scope: StructureScope & {
  selection: CaptionSelectionEndpoints;
  reviewQueue?: (next: CaptionSegment[]) => readonly string[];
}): { ok: true; next: CaptionSegment[]; preferred?: string; restoreId: string }
  | { ok: false; reason: 'scope' | 'ids' | 'anchors' | 'rows' } {
  if (scope.conflict || scope.ticket !== offer.ticket || scope.generation !== offer.generation) return { ok: false, reason: 'scope' };
  const indices = indexRows(current);
  if (indices.size !== current.length
    || offer.before.some(({ id }) => indices.has(id)) || offer.after.some(({ id }) => !indices.has(id))) {
    return { ok: false, reason: 'ids' };
  }
  const left = anchorIndex(offer.left, current, indices);
  const right = anchorIndex(offer.right, current, indices);
  if (left === null || right === null) return { ok: false, reason: 'anchors' };
  const start = left + 1;
  if (right - start !== offer.after.length
    || !offer.after.every((row, index) => persistedFieldsEqual(row, current[start + index]))) return { ok: false, reason: 'rows' };

  const next = [...current];
  next.splice(start, offer.after.length, ...offer.before);
  const { restoreId, selectionAfter } = offer;
  const { anchor, end } = scope.selection;
  const sameSelection = anchor === selectionAfter.anchor && end === selectionAfter.end;
  const queue = scope.reviewQueue?.(next);
  let preferred: string | undefined;
  if (sameSelection && (!queue || queue.includes(restoreId))) preferred = restoreId;
  else if (queue?.length && (!anchor || !queue.includes(anchor) || !end || !queue.includes(end))) preferred = queue[0];
  return { ok: true, next, preferred, restoreId };
}

export function structureUndoHoldDeadline(current: number | null, event: { type: 'offer'; now: number }
  | { type: 'save-enqueued' | 'project-switch' }): number | null {
  return event.type === 'offer' ? current ?? event.now + 10_000 : null;
}
