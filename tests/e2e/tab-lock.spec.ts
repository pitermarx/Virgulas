import { test, expect, setupDoc, unlockApp } from '../test';

// A persistent document has one writer tab. The second tab must not reach the
// lock form as a writer; it shows the takeover screen, and taking over flushes
// and locks the first tab before the second one unlocks.

test('a second tab takes over a Local document without overwriting it', async ({ page, context }) => {
  await setupDoc(page, {
    id: 'root',
    text: 'Root',
    children: [{ id: 'first-tab', text: 'First tab', children: [] }]
  });

  const second = await context.newPage();
  await second.goto('/');

  await expect(second.getByRole('heading', { name: 'Open in another tab' })).toBeVisible({ timeout: 15_000 });

  await second.getByRole('button', { name: 'Take over here' }).click();
  await expect(second.getByRole('heading', { name: /Unlock Virgulas/i })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('heading', { name: 'Open in another tab' })).toBeVisible({ timeout: 15_000 });

  await unlockApp(second, 'password');
  await expect(second.locator('body')).toHaveAttribute('data-main-view', 'rendered');
  await second.close();
});

test('Memory mode stays available in two tabs', async ({ page, context }) => {
  await page.goto('/');
  await expect(page.locator('body')).toHaveAttribute('data-main-view', 'rendered');

  const second = await context.newPage();
  await second.goto('/');
  await expect(second.locator('body')).toHaveAttribute('data-main-view', 'rendered');
  await expect(second.getByRole('heading', { name: 'Open in another tab' })).toHaveCount(0);
  await second.close();
});
