const preservedFocus = new WeakSet<HTMLElement>();

/** A notice return must keep the caller's explicit non-scrolling focus contract. */
export function focusPreservingCaptionViewport(target: HTMLElement) {
  preservedFocus.add(target);
  try { target.focus({ preventScroll: true }); }
  finally { preservedFocus.delete(target); }
}

export const isFocusPreservingCaptionViewport = (target: HTMLElement) => preservedFocus.has(target);

/** Effective caption viewport, including the narrow layout's sticky evidence. */
export function captionFieldViewport(field: HTMLElement, list: HTMLElement, workbench: HTMLElement) {
  const box = field.getBoundingClientRect();
  const listBox = list.getBoundingClientRect();
  const port = workbench.getBoundingClientRect();
  const visual = window.visualViewport;
  let top = Math.max(visual?.offsetTop ?? 0, port.top + workbench.clientTop);
  const bottom = Math.min(visual ? visual.offsetTop + visual.height : window.innerHeight,
    port.top + workbench.clientTop + workbench.clientHeight);
  for (const overlay of [workbench.querySelector<HTMLElement>('.editor-toolbar'), workbench.querySelector<HTMLElement>('.stage-column')]) {
    if (!overlay || getComputedStyle(overlay).position !== 'sticky') continue;
    const bounds = overlay.getBoundingClientRect();
    if (bounds.left < box.right && bounds.right > box.left) top = Math.max(top, bounds.bottom);
  }
  return { box, listBox, portTop: top, portBottom: bottom,
    top: Math.max(listBox.top, top), bottom: Math.min(listBox.bottom, bottom) };
}

/** Align the saved wording inside the part of the caption list below the sticky preview. */
export function revealFocusedCaptionRow(row: HTMLElement, list: HTMLElement, workbench: HTMLElement) {
  const text = row.querySelector('textarea');
  if (document.activeElement !== row || !text || !list.contains(row)) return;
  const { box, top, bottom } = captionFieldViewport(text, list, workbench);
  if (bottom <= top || box.top >= top && box.bottom <= bottom) return;
  const offset = box.top - top - Math.max(0, (bottom - top - box.height) / 2);
  list.scrollBy({ top: offset, behavior: 'instant' });
}

/** Reveal a focused editor inside the list and beneath the sticky preview. */
export function revealFocusedCaptionField(field: HTMLElement, list: HTMLElement, workbench: HTMLElement, reason: 'focus' | 'reflow' = 'focus') {
  if (document.activeElement !== field || !field.isConnected || !workbench.isConnected
    || field.closest('.caption-list') !== list || !workbench.contains(field)
    || !field.getClientRects().length) return;
  const outerScroll = /auto|scroll/.test(getComputedStyle(workbench).overflowY);
  if (!outerScroll && reason === 'focus') return;
  let viewport = captionFieldViewport(field, list, workbench);
  const { box, listBox } = viewport;
  if (reason === 'focus' && (box.bottom <= listBox.top || box.top >= listBox.bottom)) return;
  // Native focus can leave the top or bottom of a textarea clipped by the
  // list. Reveal that edge before accounting for the sticky preview outside it.
  const clip = box.top < listBox.top - 1 ? box.top - listBox.top
    : box.bottom > listBox.bottom + 1 ? box.bottom - listBox.bottom : 0;
  if (clip) {
    list.scrollBy({ top: clip, behavior: 'instant' });
    viewport = captionFieldViewport(field, list, workbench);
  }
  if (!outerScroll) return;
  // On reflow the entire list may now be below the outer viewport. Align
  // against that viewport, not its (possibly empty) intersection with the list.
  const top = reason === 'reflow' ? viewport.portTop : viewport.top;
  const bottom = reason === 'reflow' ? viewport.portBottom : viewport.bottom;
  if (bottom <= top) return;
  const shift = viewport.box.bottom > bottom ? viewport.box.bottom - bottom + 8
    : viewport.box.top < top ? viewport.box.top - top - 8 : 0;
  if (shift) workbench.scrollBy({ top: shift, behavior: 'instant' });
}
