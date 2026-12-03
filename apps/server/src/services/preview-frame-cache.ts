import type { CaptionPreviewFrame } from '@kcs/shared';

export type NativePreviewFrame = Omit<CaptionPreviewFrame, 'atMs' | 'png'> & { png: Buffer };
const maxBytes = 64 * 1024 * 1024;
const maxFrames = 512;

/** The limits apply across all projects. Store compressed bytes and encode only on delivery. */
class PreviewFrameCache {
  private readonly entries = new Map<string, { projectId: string; frame: NativePreviewFrame }>();
  private bytes = 0;

  get(projectId: string, key: string) {
    const entry = this.entries.get(key);
    if (!entry || entry.projectId !== projectId) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.frame;
  }

  put(projectId: string, key: string, frame: NativePreviewFrame) {
    if (frame.png.length > maxBytes) return;
    this.remove(key);
    this.entries.set(key, { projectId, frame });
    this.bytes += frame.png.length;
    while (this.entries.size > maxFrames || this.bytes > maxBytes) this.remove(this.entries.keys().next().value!);
  }

  private remove(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.bytes -= entry.frame.png.length;
    }
  }

  invalidate(projectId?: string) {
    for (const [key, entry] of this.entries) if (projectId === undefined || entry.projectId === projectId) this.remove(key);
  }
}

export const previewFrameCache = new PreviewFrameCache();
