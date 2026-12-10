import { test as base, expect } from '@playwright/test';
import { closeOwnedBrowserContext } from './owned-browser-routes.mjs';

export const test = base.extend({
  context: async ({ context }, use) => {
    try {
      await use(context);
    } finally {
      await closeOwnedBrowserContext(context);
    }
  },
});

export { expect };
