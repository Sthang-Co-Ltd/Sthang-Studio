import test from 'node:test';
import assert from 'node:assert/strict';
import type { CaptionSegment, CaptionProject } from '@kcs/shared';
import { summarizeProject } from '../packages/shared/src/project-summary.js';
import { captionClockIndex, captionIndices, selectedCaptionRange } from '../apps/web/src/caption-selection.js';

const cue = (id: string, startMs: number, endMs: number): CaptionSegment => ({ id, startMs, endMs, text: `ខ្មែរ ${id}` });

function linearFallback(captions: CaptionSegment[], time: number) {
  const index = captions.findIndex((item) => time < item.endMs);
  return index < 0 ? captions.length - 1 : index;
}

function reference(captions: CaptionSegment[], anchor: string | null, end: string | null, time: number) {
  if (!captions.length) return { ids: [], captions: [], startMs: 0, endMs: 0 };
  const a = captions.findIndex((item) => item.id === anchor);
  const b = captions.findIndex((item) => item.id === end);
  const first = a < 0 ? linearFallback(captions, time) : a, last = b < 0 ? first : b;
  const selected = captions.slice(Math.min(first, last), Math.max(first, last) + 1);
  return { ids: selected.map((item) => item.id), captions: selected, startMs: selected[0]?.startMs || 0, endMs: selected.at(-1)?.endMs || 0 };
}

test('selection resolution matches first-in-array semantics across gaps, overlaps, duplicates and invalid IDs', () => {
  const fixtures = [[], [cue('a', 0, 10000), cue('b', 1000, 2000), cue('c', 3000, 4000)],
    [cue('a', 4000, 5000), cue('a', 0, 2000), cue('b', 1000, 3000)]];
  for (const captions of fixtures) {
    const indices = captionIndices(captions);
    const lookup = captionClockIndex(captions);
    for (const anchor of [null, 'a', 'b', 'c', 'missing']) for (const end of [null, 'a', 'b', 'missing']) {
      for (const time of [-100, 0, 1000, 1999, 2000, 2500, 3000, 4999, 5000, 10000, 11000, NaN]) {
        const first = (anchor === null ? undefined : indices.get(anchor)) ?? lookup(time).fallback;
        const last = (end === null ? undefined : indices.get(end)) ?? first;
        assert.deepEqual(selectedCaptionRange(captions, first, last), reference(captions, anchor, end, time));
      }
    }
  }
});

test('summary includes only the home contract and does not read or expose transcript/media payloads', () => {
  const project = {
    id: 'p', title: 'ខ្មែរ', createdAt: '2026-01-01', updatedAt: '2026-01-02', captions: [cue('a', 0, 1000)],
    get transcript() { throw new Error('Summary must not read transcript'); },
    get media() { throw new Error('Summary must not read source media'); },
  } as unknown as CaptionProject;
  const result = summarizeProject(project);
  assert.deepEqual(result, { id: 'p', title: 'ខ្មែរ', createdAt: '2026-01-01', updatedAt: '2026-01-02', captionCount: 1 });
  result.title = 'changed';
  assert.equal(project.title, 'ខ្មែរ');
});

test('clock lookup matches the original active and fallback rules for sorted and legacy overlapping cues', () => {
  const cues = [[20,60],[20,40],[25,30],[50,100],[120,180]].map(([startMs,endMs],i) => ({id:String(i),text:'text',startMs,endMs}));
  for (const rows of [[], cues, [...cues].reverse()]) {
    const lookup = captionClockIndex(rows);
    for (let time = -5; time <= 185; time++) {
      assert.deepEqual(lookup(time), {
        active: rows.find(c => c.startMs <= time && time < c.endMs) ?? null,
        fallback: linearFallback(rows, time),
      });
    }
  }
});
