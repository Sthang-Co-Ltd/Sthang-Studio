/** Prefix sums of measured (or estimated) row border-box heights, in list order. */
export class CaptionHeightIndex {
  readonly ids: readonly string[];
  private readonly positions = new Map<string, number>();
  private readonly repeatedKeys = new Map<number, string>();
  private readonly repeatedPositions = new Map<string, number>();
  private readonly heights: Float64Array;
  private readonly sums: Float64Array;

  constructor(captions: readonly { id: string }[], measured: Pick<ReadonlyMap<string, number>, 'get'>, estimate = 100) {
    this.ids = captions.map(({ id }) => id);
    this.heights = new Float64Array(captions.length);
    this.sums = new Float64Array(captions.length + 1);
    const repeats = new Map<string, number>();
    this.ids.forEach((id, i) => {
      if (!this.positions.has(id)) this.positions.set(id, i);
      else {
        const occurrence = (repeats.get(id) ?? 0) + 1;
        repeats.set(id, occurrence);
        const key = occurrence + ':' + id;
        this.repeatedKeys.set(i, key);
        this.repeatedPositions.set(key, i);
      }
      const cached = measured instanceof CaptionHeightIndex
        ? measured.heightForRow(this.rowKey(i)) : measured.get(id);
      const height = cached !== undefined && Number.isFinite(cached) && cached > 0 ? cached
        : Number.isFinite(estimate) && estimate > 0 ? estimate : 100;
      this.heights[i] = height;
      const slot = i + 1;
      this.sums[slot] += height;
      const parent = slot + (slot & -slot);
      if (parent < this.sums.length) this.sums[parent] += this.sums[slot];
    });
  }

  get(id: string) {
    const i = this.positions.get(id);
    return i === undefined ? undefined : this.heights[i];
  }
  position(id: string | null | undefined) { return id == null ? undefined : this.positions.get(id); }
  // Logical actions use the first occurrence. Geometry and native focus
  // distinguish every occurrence, including legacy rows with the same ID.
  rowKey(i: number) { return this.repeatedKeys.get(i) ?? '0:' + this.ids[i]; }
  rowPosition(key: string) { return key.startsWith('0:') ? this.position(key.slice(2)) : this.repeatedPositions.get(key); }
  private heightForRow(key: string) {
    const i = this.rowPosition(key);
    return i === undefined ? undefined : this.heights[i];
  }
  sameOrder(captions: readonly { id: string }[]) {
    return captions.length === this.ids.length && captions.every(({ id }, i) => id === this.ids[i]);
  }
  offset(end: number) {
    let result = 0, slot = 0;
    // Sum blocks left to right in both directions of the lookup. Floating
    // point addition in a different order can put an exact edge one row early.
    for (let remaining = Math.min(this.ids.length, Math.floor(end)); remaining > 0;) {
      const block = 2 ** (31 - Math.clz32(remaining));
      slot += block;
      result += this.sums[slot];
      remaining -= block;
    }
    return result;
  }
  measure(i: number, height: number): number {
    if (!Number.isInteger(i) || i < 0 || i >= this.ids.length || !(height > 0) || !Number.isFinite(height)) return 0;
    const difference = height - this.heights[i];
    if (!difference) return 0;
    this.heights[i] = height;
    for (let slot = i + 1; slot < this.sums.length; slot += slot & -slot) this.sums[slot] += difference;
    return difference;
  }
  /** The row containing y. At either edge clamp to the nearest row. */
  rowAt(y: number) {
    let slot = 0, top = 0;
    for (let step = 2 ** Math.floor(Math.log2(this.ids.length || 1)); step >= 1; step /= 2) {
      const next = slot + step;
      if (next < this.sums.length && top + this.sums[next] <= y) {
        top += this.sums[next];
        slot = next;
      }
    }
    return Math.min(slot, this.ids.length - 1);
  }

  window(top: number, height: number, pins: readonly (string | null | undefined)[], focusedKey: string | null) {
    const overscan = Math.max(320, height / 2);
    const first = this.rowAt(top - overscan);
    if (first < 0) return [];
    const last = this.rowAt(top + height + overscan);
    const indexes = new Set<number>();
    for (let i = first; i <= last; i++) indexes.add(i);
    for (const id of pins) {
      const i = this.position(id);
      if (i !== undefined) indexes.add(i);
    }
    // Keep natural forward and reverse Tab order even when focus is far away.
    const i = focusedKey === null ? undefined : this.rowPosition(focusedKey);
    if (i !== undefined) for (let at = Math.max(0, i - 1); at <= Math.min(i + 1, this.ids.length - 1); at++) indexes.add(at);
    return [...indexes].sort((a, b) => a - b);
  }
}

/** Preserve the first surviving row's visual offset through insert, delete or reorder. */
export function remapCaptionTop(before: CaptionHeightIndex, after: CaptionHeightIndex, top: number) {
  const first = before.rowAt(top);
  for (let i = first; i >= 0 && i < before.ids.length; i++) {
    const next = after.rowPosition(before.rowKey(i));
    if (next !== undefined) return top + after.offset(next) - before.offset(i);
  }
  return top;
}
