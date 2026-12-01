import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaptionSegment, CaptionWordTiming } from '@kcs/shared';

// Time the same local occurrence guard used before prepared highlights are
// published. Include overlapping cues and measured words crossing cue edges.
const root = await mkdtemp(join(tmpdir(), 'studio-highlight-benchmark-'));
try {
  process.env.STHANG_STUDIO_STATE_ROOT = root;
  process.env.STHANG_STUDIO_ENV_FILE = join(root, 'absent.env');
  process.env.DOTENV_CONFIG_QUIET = 'true';
  const { guardPreparedHighlightTracks } = await import('../apps/server/src/services/word-highlight-engine.js');
  for (const count of [250, 1500, 5000]) {
    const order: CaptionSegment[] = Array.from({ length: count }, (_, i) => ({
      id: String(i), text: 'ខ្មែរ Studio', startMs: i * 1500, endMs: i * 1500 + (i % 17 === 0 ? 1800 : 1300),
    }));
    const drafts = order.map((caption, i) => {
      const words = [[0, 5], [6, 12]].map(([startOffset, endOffset], j) => ({
        id: caption.id + '-' + j, startOffset, endOffset, startMs: caption.startMs + j * 600,
        endMs: caption.startMs + (j === 1 && i % 31 === 0 ? 1750 : (j + 1) * 600), source: 'aligned' as const,
      }));
      const track: CaptionWordTiming & { evidence: 2 } = { version: 1, evidence: 2, text: caption.text, words };
      return { caption, consulted: order.slice(Math.max(0, i - 1), i + 2), track };
    });
    const digest = (tracks: CaptionWordTiming[]) => createHash('sha256').update(JSON.stringify(tracks)).digest('hex');
    const expected = digest(guardPreparedHighlightTracks(drafts, order));
    const samplesMs = Array.from({ length: 7 }, () => {
      const start = performance.now();
      const tracks = guardPreparedHighlightTracks(drafts, order);
      const elapsed = performance.now() - start;
      assert.equal(digest(tracks), expected);
      return elapsed;
    }).sort((a, b) => a - b);
    console.log(JSON.stringify({ count, samplesMs, medianMs: samplesMs[3], p95Ms: samplesMs[6], outputSha256: expected }));
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
