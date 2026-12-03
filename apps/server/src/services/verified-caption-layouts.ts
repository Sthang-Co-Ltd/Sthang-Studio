/** A project may reuse only its own verified native documents. The limit is
 * global so opening additional projects cannot increase retained evidence. */
export const MAX_STATE_CACHE = 4096;
export type CaptionBounds = readonly [number, number, number, number];

export class VerifiedCaptionLayouts {
  private readonly entries = new Map<string, { projectId: string; bounds?: CaptionBounds }>();

  has(signature: string, projectId: string) {
    const entry = this.entries.get(signature);
    if (!entry || entry.projectId !== projectId) return false;
    this.remember(signature, projectId, entry.bounds);
    return true;
  }

  getBounds(signature: string, projectId: string): CaptionBounds | undefined {
    const entry = this.entries.get(signature);
    if (!entry || entry.projectId !== projectId) return undefined;
    this.remember(signature, projectId, entry.bounds);
    return entry.bounds;
  }

  remember(signature: string, projectId: string, bounds?: CaptionBounds) {
    this.entries.delete(signature);
    this.entries.set(signature, bounds ? { projectId, bounds } : { projectId });
    if (this.entries.size > MAX_STATE_CACHE) this.entries.delete(this.entries.keys().next().value!);
  }

  invalidate(projectId?: string) {
    for (const [key, entry] of this.entries) if (projectId === undefined || entry.projectId === projectId) this.entries.delete(key);
  }
}
