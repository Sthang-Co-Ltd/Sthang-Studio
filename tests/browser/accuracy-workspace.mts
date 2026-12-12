import { expect, type Page } from '@playwright/test';

const accuracyWorkspace = (page: Page) => page.getByRole('complementary', { name: 'Accuracy workspace', exact: true });

export async function openAccuracy(page: Page) {
  if (!(await accuracyWorkspace(page).isVisible())) {
    const stage = page.getByRole('navigation', { name: 'Project stages', exact: true })
      .getByRole('button', { name: 'Captions', exact: true, pressed: false });
    if (await stage.isVisible() && await stage.isEnabled()) await stage.click();
    const inline = page.getByRole('complementary', { name: 'Generate captions workspace', exact: true })
      .getByRole('button', { name: /^(Add|Edit) context$/ });
    const toolbar = page.getByRole('navigation', { name: 'Caption workspace tools', exact: true })
      .getByRole('button', { name: /^Accuracy\b/, pressed: false });
    await inline.or(toolbar).click();
  }
  return expectAccuracyOpen(page);
}

// Accuracy-only Restore opens this workspace after reading the saved project.
// Clicking the toolbar during that read can toggle the restored fields closed.
export async function expectAccuracyOpen(page: Page) {
  const workspace = accuracyWorkspace(page);
  await expect(workspace).toBeVisible();
  return {
    description: workspace.getByLabel('What is this video about?', { exact: true }),
    vocabulary: workspace.getByLabel('Key terms', { exact: true }),
  };
}
