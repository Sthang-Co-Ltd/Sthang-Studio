import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CaptionSegment, RegenerationProposal } from '@kcs/shared';
import { accuracyPayload, createAccuracyContextDraft } from '../apps/web/src/accuracy-context-draft.js';
import { distributePreviewText } from '../apps/web/src/caption-text.js';
import { reconcileDraftCaptionRows } from '../apps/web/src/caption-selection.js';

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  return nextLoad(url, context);
} });
Object.assign(globalThis, { React });
const { RegenerationReviewDock } = await import('../apps/web/src/components/RegenerationReviewDock.js');

const cue = (id: string, text: string, startMs: number, endMs: number): CaptionSegment => ({ id, text, startMs, endMs });

test('a saved glossary and a new term typed below 100 displayed defaults both survive the server cap', () => {
  const defaults = Array.from({ length: 100 }, (_, i) => 'Default ' + i);
  const draft = createAccuracyContextDraft();
  draft.reset('project', { description: '', vocabulary: ['ឈ្មោះ', defaults[99]] }, defaults);
  draft.edit({ vocabulary: draft.fields.vocabulary + '\nNew name | alias' });
  const requested = accuracyPayload(draft.fields, defaults).vocabulary.slice(0, 100);
  assert.deepEqual(requested, ['ឈ្មោះ', 'New name | alias', defaults[99], ...defaults.slice(0, 97)]);
});

test('preview redistributes whole tokens by cue duration and keeps fallback wording in empty or locked slots', () => {
  const first = cue('a', 'A', 0, 1000), second = cue('b', 'B', 1000, 3000);
  assert.deepEqual(distributePreviewText('Extraordinary! ខ្មែរ CapCut today', [first, second]).map(row => row.text),
    ['Extraordinary!', 'ខ្មែរ CapCut today']);
  const locked = { ...first, textLocked: true };
  assert.deepEqual(distributePreviewText('one two', [locked, second]).map(row => row.text), ['A', 'two']);
  assert.deepEqual(distributePreviewText('single', [first, second]).map(row => row.text), ['single', 'B']);
});

test('draft reconciliation retains an untouched duplicate and its track across an indexed edit and a deletion', () => {
  const first = cue('old-id', 'One', 0, 900);
  const locked: CaptionSegment = { ...cue('old-id', 'Two', 1000, 2000), textLocked: true, wordTiming: {
    version: 1, text: 'Two', words: [{ id: 'w', startOffset: 0, endOffset: 3, startMs: 1100, endMs: 1900, source: 'manual' }],
  } };
  const changed = { ...first, text: 'Three' };
  const result = reconcileDraftCaptionRows([first, locked], [changed, locked], false);
  assert.deepEqual(result[0], changed);
  assert.equal(result[1], locked);
  assert.equal(reconcileDraftCaptionRows([first, locked], [locked], true)[0], locked);
});

for (const count of [undefined, 0, 1, 2]) test('Deep Verify discloses the available listens, candidate count ' + count, () => {
  const candidates = Array.from({ length: count ?? 0 }, (_, i) => ({
    id: String(i), label: 'Listen', selected: !i, text: 'Hello', model: 'fixture', alignmentCoverage: 1, advisoryScore: 1, meanAlignmentScore: 1, lowConfidenceTokens: 0, totalTokens: 1,
  }));
  const proposal = { id: 'p', projectId: 'project', projectTitle: 'Fixture', createdAt: '', expiresAt: '', passNumber: 1, unchangedCount: 0, strategy: 'deep-verify', startMs: 0, endMs: 1000, currentCaptions: [],
    proposedCaptions: [cue('a', 'Hello', 0, 1000)], changes: [], lockedCaptionsPreserved: 0,
    candidates: count === undefined ? undefined : candidates, selectedCandidateReason: 'First listen completed.' } satisfies RegenerationProposal;
  const noop = () => {};
  const html = renderToStaticMarkup(React.createElement(RegenerationReviewDock, { proposal, busy: false,
    previewMode: 'proposed', loop: false, editedText: 'Hello', accuracyHint: '', onPreviewMode: noop, onLoop: noop,
    onReplay: noop, onSeek: noop, onEditedText: noop, onAccuracyHint: noop, onApply: noop, onRefine: noop }));
  assert.equal(html.includes('Only one listen succeeded.'), (count ?? 0) < 2);
  assert.ok(html.includes('First listen completed.'));
});
