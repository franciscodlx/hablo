import { expect, type Page, test } from '@playwright/test';

import { PRESENTER_KEY } from '../playwright.config';

const shot = (page: Page, name: string, fullPage = false) =>
  page.screenshot({ path: `docs/screenshots/${name}.png`, animations: 'disabled', fullPage });

async function say(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox');
  await box.fill(text);
  await page.getByRole('button', { name: 'Say it' }).click();
  await expect(box).toHaveValue('');
}

const yourLine = (page: Page) => page.getByRole('log', { name: 'Your line with Hablo' });
const habloLine = (page: Page) => page.getByRole('log', { name: /^Hablo's call to/u });

test('gallery: home, a mission by typing, the consult, the result, insights', async ({ page }) => {
  test.setTimeout(120_000);
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/');
  await page.getByLabel('I speak').selectOption('es-MX');
  await shot(page, '1-home');

  await page.getByRole('button', { name: /Call by typing/u }).click();
  await expect(yourLine(page)).toContainText('Hola, soy Hablo');
  await say(
    page,
    'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134 para una cita de chequeo.',
  );
  await expect(yourLine(page)).toContainText('¿Hago la llamada?');
  await say(page, 'Sí, por favor.');
  await expect(yourLine(page)).toContainText('Listo');
  await say(page, 'No, eso es todo, gracias.');

  await expect(yourLine(page)).toContainText('¿Cuál es tu fecha de nacimiento?');
  await expect(habloLine(page)).toContainText('an AI assistant calling on behalf of Ana Ruiz');
  await shot(page, '2-consult');
  await say(page, 'Nací el 1 de febrero de 1960.');

  await expect(page.getByRole('heading', { name: '✅ Achieved' })).toBeVisible({ timeout: 30_000 });
  await expect(yourLine(page)).toContainText('te llamo con el resultado');
  await say(page, 'Perfecto, gracias. Adiós.');
  await expect(page.getByRole('status').filter({ hasText: 'Done' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot(page, '3-result', true);
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await shot(page, '4-result-dark', true);

  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto(`/insights?key=${PRESENTER_KEY}`);
  await expect(page.getByRole('table', { name: 'Languages bridged' })).toContainText('Spanish → English');
  await shot(page, '5-insights');
});
