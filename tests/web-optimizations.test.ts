import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CaptionSegment } from '@kcs/shared';
import { deriveCaptionReview } from '../apps/web/src/review.js';
import { captionIndices } from '../apps/web/src/caption-selection.js';

// Polyfill React global for tsx-loaded JSX components
(globalThis as unknown as { React: typeof React }).React = React;

import { CaptionEditor } from '../apps/web/src/components/CaptionEditor.js';
import { FindReplacePanel } from '../apps/web/src/components/FindReplacePanel.js';
import { computeSpectrum } from '../apps/web/src/audio/spectrum.js';

function makeCaption(id: string, text: string, startMs: number, endMs: number, extra: Partial<CaptionSegment> = {}): CaptionSegment {
  return { id, text, startMs, endMs, ...extra };
}

function renderEditor(captions: CaptionSegment[], reviewMode = false) {
  return renderToStaticMarkup(React.createElement(CaptionEditor, {
    captions,
    active: null,
    playheadMs: 0,
    selection: { ids: [], idSet: new Set<string>() },
    captionIndexMap: captionIndices(captions),
    review: deriveCaptionReview(captions, []),
    reviewMode,
    onChange: () => {},
    onSeek: () => {},
    onSelect: () => {},
    onTextCommit: () => {},
  }));
}

// ---------------------------------------------------------------------------
// Item 1: CaptionEditor render-path indexing
// ---------------------------------------------------------------------------

test('CaptionEditor displays row numbers matching original caption indices', () => {
  const captions: CaptionSegment[] = [
    makeCaption('c-1', 'Caption 1', 0, 1000),
    makeCaption('c-2', 'Caption 2', 1000, 2000),
    makeCaption('c-3', 'Caption 3', 2000, 3000),
  ];

  const html = renderEditor(captions);

  assert.ok(html.includes('<span class="row-index">1</span>'), 'Row 1 index is 1');
  assert.ok(html.includes('<span class="row-index">2</span>'), 'Row 2 index is 2');
  assert.ok(html.includes('<span class="row-index">3</span>'), 'Row 3 index is 3');
});

test('CaptionEditor numbers duplicate IDs by their own source rows', () => {
  const captions: CaptionSegment[] = [
    makeCaption('dup-1', 'First instance', 0, 1000),
    makeCaption('unique', 'Middle caption', 1000, 2000),
    makeCaption('dup-1', 'Second instance with duplicate ID', 2000, 3000),
  ];

  const html = renderEditor(captions);

  const matches = [...html.matchAll(/<span class="row-index">(\d+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(matches, ['1', '2', '3']);
});

test('CaptionEditor in review mode displays original caption array indices for filtered subset', () => {
  const captions: CaptionSegment[] = [
    makeCaption('c-1', 'Clean caption 1', 0, 1000, { approved: true }),
    makeCaption('c-2', 'Fast caption number two', 1100, 1600, { approved: false }),
    makeCaption('c-3', 'Clean caption 3', 2000, 3000, { approved: true }),
    makeCaption('c-4', 'Overlapping caption', 2900, 4000, { approved: false }),
  ];

  const html = renderEditor(captions, true);

  // Visible rows should only be c-2 and c-4, but their row numbers should be 2 and 4
  const matches = [...html.matchAll(/<span class="row-index">(\d+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(matches, ['2', '4'], 'Review mode displays original list indices 2 and 4');
});

test('CaptionEditor initially mounts a bounded window with the full logical count', () => {
  const count = 500;
  const captions: CaptionSegment[] = Array.from({ length: count }, (_, i) =>
    makeCaption(`cap-${i}`, `Caption text ${i}`, i * 1000, (i + 1) * 1000)
  );

  const html = renderEditor(captions);

  const matches = [...html.matchAll(/<span class="row-index">(\d+)<\/span>/g)].map((m) => m[1]);
  assert.ok(matches.length >= 10 && matches.length < 32);
  assert.match(html, /aria-setsize="500"/);
  assert.equal(matches[0], '1', 'First caption index is 1');
  assert.equal(matches[9], '10', 'Tenth caption index is 10');
  assert.equal(matches.at(-1), String(matches.length));
});

// ---------------------------------------------------------------------------
// Item 2: WaveformEditor lazy spectrum computation
// ---------------------------------------------------------------------------

test('computeSpectrum computes normalized energy array across columns and frequency bands', () => {
  // Generate 1 second of 44.1kHz audio with a 440Hz tone
  const sampleRate = 44100;
  const samples = new Float32Array(sampleRate);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }

  const columns = 50;
  const bands = 20;
  const spectrum = computeSpectrum(samples, columns, bands);

  assert.equal(spectrum.columns, columns);
  assert.equal(spectrum.bands, bands);
  assert.equal(spectrum.values.length, columns * bands);

  // All values should be finite numbers in [0, 1]
  let hasNonZero = false;
  for (let i = 0; i < spectrum.values.length; i++) {
    const val = spectrum.values[i];
    assert.ok(!Number.isNaN(val), `Value at ${i} is NaN`);
    assert.ok(val >= 0 && val <= 1, `Value ${val} at ${i} is outside [0, 1]`);
    if (val > 0) hasNonZero = true;
  }
  assert.ok(hasNonZero, 'Spectrum should have non-zero energy for active tone');
});

test('computeSpectrum handles silent buffer without division by zero or NaN', () => {
  const silent = new Float32Array(1000);
  const spectrum = computeSpectrum(silent, 10, 5);

  assert.equal(spectrum.values.length, 50);
  for (let i = 0; i < spectrum.values.length; i++) {
    assert.equal(spectrum.values[i], 0, `Silent buffer value at ${i} should be 0`);
  }
});

// ---------------------------------------------------------------------------
// Item 3: FindReplacePanel closed state work suppression
// ---------------------------------------------------------------------------

test('FindReplacePanel rendering smoke check: returns null markup when open is false', () => {
  const captions: CaptionSegment[] = [
    makeCaption('c-1', 'Hello world', 0, 1000),
    makeCaption('c-2', 'Foo bar', 1000, 2000),
  ];

  const html = renderToStaticMarkup(
    React.createElement(FindReplacePanel, {
      open: false,
      captions,
      selectedIds: [],
      initialSearch: 'Hello',
      onClose: () => {},
      onApply: () => {},
      onRemember: async () => true,
    })
  );

  assert.equal(html, '', 'Closed FindReplacePanel renders empty HTML');
});

test('FindReplacePanel rendering smoke check: renders modal markup structure when open is true', () => {
  const captions: CaptionSegment[] = [
    makeCaption('c-1', 'Hello world', 0, 1000),
    makeCaption('c-2', 'Another hello', 1000, 2000),
    makeCaption('c-3', 'Unrelated text', 2000, 3000),
  ];

  const html = renderToStaticMarkup(
    React.createElement(FindReplacePanel, {
      open: true,
      captions,
      selectedIds: [],
      initialSearch: 'hello',
      onClose: () => {},
      onApply: () => {},
      onRemember: async () => true,
    })
  );

  assert.ok(html.includes('Correct everywhere'), 'Panel title rendered');
  assert.ok(html.includes('Preview every occurrence'), 'Preview description rendered');
  assert.ok(html.includes('find-replace-modal'), 'Modal class rendered');
});
