/** A project may reuse only its own verified native documents. The limit is
 * global so opening additional projects cannot increase retained evidence. */
export const MAX_STATE_CACHE = 4096;
export class VerifiedCaptionLayouts {
  private readonly entries = new Map<string, string>();

  has(signature: string, projectId: string) {
    if (this.entries.get(signature) !== projectId) return false;
    this.remember(signature, projectId);
    return true;
  }

  remember(signature: string, projectId: string) {
    this.entries.delete(signature);
    this.entries.set(signature, projectId);
    if (this.entries.size > MAX_STATE_CACHE) this.entries.delete(this.entries.keys().next().value!);
  }

  invalidate(projectId?: string) {
    for (const [key, scope] of this.entries) if (projectId === undefined || scope === projectId) this.entries.delete(key);
  }
}
