interface Interval { startMs: number; endMs: number }

/** Candidate lookup for a read-only snapshot. Preserve input order, including
 * ties. Callers still apply their own strict overlap and provenance rules. */
export class TimeRangeIndex<T extends Interval> {
  private readonly rows: Array<Interval & { value: T; index: number }>;
  private readonly prefixEnds: Float64Array;
  private readonly ordered: boolean;
  private readonly valid: boolean;

  constructor(private readonly values: readonly T[]) {
    this.rows = values.map((value, index) => {
      const { startMs, endMs } = value;
      return { startMs, endMs, value, index };
    });
    this.valid = this.rows.every(({ startMs, endMs }) => Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= endMs);
    this.ordered = this.rows.every((row, i) => !i || row.startMs >= this.rows[i - 1].startMs);
    if (this.valid && !this.ordered) this.rows.sort((a, b) => a.startMs - b.startMs || a.index - b.index);
    let end = -Infinity;
    this.prefixEnds = Float64Array.from(this.rows, row => end = Math.max(end, row.endMs));
  }

  candidates(from: number, to: number): readonly T[] {
    if (!this.valid || !Number.isFinite(from) || !Number.isFinite(to) || to < from) return this.values;
    let low = 0, high = this.rows.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (this.prefixEnds[mid] < from) low = mid + 1;
      else high = mid;
    }
    const hits = [];
    for (let i = low; i < this.rows.length && this.rows[i].startMs <= to; i++) {
      if (this.rows[i].endMs >= from) hits.push(this.rows[i]);
    }
    if (!this.ordered) hits.sort((a, b) => a.index - b.index);
    return hits.map(row => row.value);
  }
}
