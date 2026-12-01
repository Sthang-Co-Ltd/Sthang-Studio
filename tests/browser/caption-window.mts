import { expect, type Page } from '@playwright/test';

export async function expectCaptionWindow(page: Page, count: number) {
  const items = page.locator('.caption-list > [role=listitem]');
  await expect(items.first()).toHaveAttribute('aria-setsize', String(count));
  expect(await items.count()).toBeLessThan(48);
}

/** Drive the native scrollbar using only the positions exposed to readers. */
export async function scrollToCaption(page: Page, position: number) {
  const list = page.locator('.caption-list');
  const item = list.locator(`[aria-posinset="${position}"]`);
  await list.evaluate(async (node, target) => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const mounted = node.querySelector<HTMLElement>(`[aria-posinset="${target}"]`);
      if (mounted) {
        const row = mounted.getBoundingClientRect(), port = node.getBoundingClientRect();
        if (row.top >= port.top - 1 && row.bottom <= port.bottom + 1) return;
        node.scrollTop += row.top - port.top + (row.height - port.height) / 2;
        await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
        continue;
      }
      const gaps = [...node.querySelectorAll<HTMLElement>(':scope > [role=presentation]')];
      for (const gap of gaps) {
        const first = Number(gap.previousElementSibling?.getAttribute('aria-posinset') ?? 0) + 1;
        const last = gap.nextElementSibling
          ? Number(gap.nextElementSibling.getAttribute('aria-posinset')) - 1
          : Number(node.querySelector('[aria-setsize]')?.getAttribute('aria-setsize'));
        if (target < first || target > last) continue;
        const box = gap.getBoundingClientRect();
        node.scrollTop += box.top - node.getBoundingClientRect().top
          + box.height * (target - first + 0.5) / (last - first + 1) - node.clientHeight / 2;
        break;
      }
      await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
    }
  }, position);
  await expect(item).toBeAttached();
}
