import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { revealFocusedCaptionRow } from '../caption-field-viewport';
import { CaptionHeightIndex, remapCaptionTop } from './caption-height-index';

const emptyMeasurements = new Map<string, number>();

export function useCaptionWindow(
  list: RefObject<HTMLDivElement | null>, captions: readonly { id: string }[], review: boolean,
  focused: string | null, owner: string | null, selection: string | undefined, destination: string | null,
) {
  const committed = useRef<{ index: CaptionHeightIndex; review: boolean } | null>(null);
  const index = useMemo(() => {
    const previous = committed.current;
    if (previous?.review === review && previous.index.sameOrder(captions)) return previous.index;
    return new CaptionHeightIndex(captions, previous?.review === review ? previous.index : emptyMeasurements);
  }, [captions, review]);
  const virtual = captions.length > 32;
  const [viewport, setViewport] = useState({ top: 0, height: 700 });
  const [revision, setRevision] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const mounted = useRef(new Map<string, HTMLElement>());
  const padding = useRef(0);
  const compensated = useRef<number | null>(null);
  const rounding = useRef(0);
  const landing = useRef<{ key: string; top: number; offset: number; nativeFocus: boolean } | null>(null);
  const nativeDestination = useRef<string | null>(null);
  const readViewport = useCallback(() => {
    const node = list.current;
    if (!node) return;
    const top = node.scrollTop - padding.current, height = node.clientHeight;
    setViewport(old => old.top === top && old.height === height ? old : { top, height });
  }, [list]);
  const observeRow = useCallback((id: string, node: HTMLElement | null) => {
    const old = mounted.current.get(id);
    if (old) observer.current?.unobserve(old);
    if (node) {
      mounted.current.set(id, node);
      observer.current?.observe(node, { box: 'border-box' });
    } else mounted.current.delete(id);
  }, []);
  useLayoutEffect(() => {
    const node = list.current;
    const previous = committed.current;
    committed.current = { index, review };
    if (!node || !virtual) return;
    padding.current = parseFloat(getComputedStyle(node).paddingTop) || 0;
    if (previous && previous.index !== index && previous.review === review) {
      const top = node.scrollTop - padding.current;
      const next = remapCaptionTop(previous.index, index, top);
      if (next !== top) {
        node.scrollTop = next + padding.current;
        compensated.current = node.scrollTop;
      }
    }
    readViewport();
    const resize = new ResizeObserver(entries => {
      const originalTop = node.scrollTop;
      // On a far seek the destination was mounted among estimated gaps.
      // Refine against that cue when its newly visible neighbors report sizes.
      const jump = landing.current;
      const mountedDestination = jump && jump.top === originalTop ? mounted.current.get(jump.key) : null;
      const destination = jump?.nativeFocus && mountedDestination !== document.activeElement ? null : mountedDestination;
      const first = index.rowAt(originalTop - padding.current);
      let shift = 0, changed = false;
      for (const entry of entries) {
        if (entry.target === node) continue;
        const row = entry.target as HTMLElement;
        const key = row.parentElement?.dataset.rowKey;
        if (key === undefined || mounted.current.get(key) !== row) continue;
        const i = index.rowPosition(key);
        if (i === undefined) continue;
        const height = entry.borderBoxSize[0]?.blockSize ?? row.getBoundingClientRect().height;
        const delta = index.measure(i, height);
        if (delta) {
          changed = true;
          if (i < first) shift += delta;
        }
      }
      // Publish spacer changes and compensate once, before this frame paints.
      // Only rows strictly above the anchor participate in the correction.
      if (jump && !destination) landing.current = null;
      // Tall neighbors can push the destination outside overscan while the
      // spacers are committed. Resolve its new position before it can unmount.
      const target = destination && jump ? index.rowPosition(jump.key) : undefined;
      if (target !== undefined && destination && jump) {
        const height = destination.getBoundingClientRect().height;
        const offset = Math.max(0, Math.min(jump.offset, node.clientHeight - height - padding.current));
        shift = padding.current + index.offset(target) - originalTop - offset;
      }
      if (changed) flushSync(() => setRevision(value => value + 1));
      if (shift) {
        const desired = originalTop + shift + (destination ? 0 : rounding.current);
        node.scrollTop = desired;
        const applied = node.scrollTop;
        // Chromium quantizes scrollTop at the device scale. Carry subpixel
        // corrections forward so repeated asynchronous measurements never drift.
        rounding.current = applied > 0 && applied < node.scrollHeight - node.clientHeight ? desired - applied : 0;
        compensated.current = applied;
        if (destination && jump) jump.top = applied;
      }
      if (jump?.nativeFocus && destination) {
        const workbench = node.closest<HTMLElement>('.editor-workbench');
        if (workbench) {
          // Native modal return lands before distant row estimates settle. Its
          // raw list offset may now be under the narrow layout's sticky preview.
          // Complete the focus reveal after the virtual spacers are committed.
          const before = node.scrollTop;
          revealFocusedCaptionRow(destination, node, workbench);
          if (node.scrollTop !== before) {
            jump.top = compensated.current = node.scrollTop;
            jump.offset = destination.getBoundingClientRect().top - node.getBoundingClientRect().top;
            rounding.current = 0;
          }
        }
      }
      readViewport();
    });
    observer.current = resize;
    resize.observe(node);
    for (const row of mounted.current.values()) resize.observe(row, { box: 'border-box' });
    return () => { resize.disconnect(); observer.current = null; };
  }, [index, review, virtual, list, readViewport]);
  const landed = (row: HTMLElement, nativeFocus = false) => {
    const key = row.parentElement?.dataset.rowKey, node = list.current;
    if (!node || !key) return;
    landing.current = { key, top: node.scrollTop, offset: row.getBoundingClientRect().top - node.getBoundingClientRect().top, nativeFocus };
    readViewport();
  };
  const onScroll = () => {
    // Modal return focus uses native scrollIntoView after focusing the row.
    // Capture its actual landing before replacing the old window with neighbors.
    const key = nativeDestination.current;
    nativeDestination.current = null;
    const row = key === null ? undefined : mounted.current.get(key);
    const nativeLanding = !!row && row === document.activeElement;
    if (nativeLanding) landed(row, true);
    else if (virtual) readViewport();
    const own = compensated.current !== null && compensated.current === list.current?.scrollTop;
    if (!own) rounding.current = 0;
    compensated.current = null;
    return own || nativeLanding;
  };
  const layout = useMemo(() => {
    const indexes = virtual ? index.window(viewport.top, viewport.height, [owner, selection, destination], focused)
      : index.ids.map((_, i) => i);
    let end = 0;
    const items = indexes.map(i => {
      const gap = virtual && i > end ? index.offset(i) - index.offset(end) : 0;
      end = i + 1;
      return { i, gap };
    });
    return { items, tail: virtual ? index.offset(index.ids.length) - index.offset(end) : 0 };
  }, [virtual, index, viewport, owner, selection, destination, focused, revision]);
  const expectNativeReveal = (row: HTMLElement) => {
    const node = list.current;
    if (!virtual || !node) return;
    const bounds = node.getBoundingClientRect(), target = row.getBoundingClientRect();
    if (target.bottom <= bounds.top || target.top >= bounds.bottom) nativeDestination.current = row.parentElement?.dataset.rowKey ?? null;
  };
  const cancelLanding = () => { landing.current = null; nativeDestination.current = null; };
  const recordInstantScroll = () => { compensated.current = list.current?.scrollTop ?? null; };
  return { layout, observeRow, onScroll, index, virtual, landed, expectNativeReveal, cancelLanding, recordInstantScroll };
}
