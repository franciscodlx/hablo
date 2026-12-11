import { expect, test } from '@playwright/test';

import { expectAccessible } from './helpers';

test('the home page explains Hablo and offers the ways to try it', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText("I'll make the call.");
  await expect(page.getByRole('button', { name: /Call by typing/u })).toBeVisible();
  // No Twilio voice or "call me" configured in this run: those options are not offered.
  await expect(page.getByRole('button', { name: /Call from this browser/u })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Or have Hablo call your phone' })).toHaveCount(0);
  await expect(page.getByLabel('I speak')).toHaveValue('en-US');
  await expectAccessible(page);
});

test('the skip link jumps to the content', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
});

test('a bad presenter link says so', async ({ page }) => {
  await page.goto('/present?key=wrong-key-0000000000');
  await expect(page.getByRole('alert')).toHaveText('This presenter link is not valid.');
  await page.goto('/insights?key=wrong-key-0000000000');
  await expect(page.getByRole('alert')).toHaveText('This insights link is not valid.');
});
