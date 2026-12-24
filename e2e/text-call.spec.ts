import { expect, type Page, test } from '@playwright/test';

import { PRESENTER_KEY } from '../playwright.config';
import { expectAccessible } from './helpers';

async function say(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox');
  await box.fill(text);
  await page.getByRole('button', { name: 'Say it' }).click();
  await expect(box).toHaveValue('');
}

const yourLine = (page: Page) => page.getByRole('log', { name: 'Your line with Hablo' });
const habloLine = (page: Page) => page.getByRole('log', { name: /^Hablo's call to/u });

test('a whole mission by typing: menu, consult, booking, callback (ADR 0015)', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await page.getByLabel('I speak').selectOption('es-MX');
  await page.getByRole('button', { name: /Call by typing/u }).click();

  await expect(page).toHaveURL(/\/c\/CA[0-9a-f]+\?key=/u);
  await expect(yourLine(page)).toContainText('Hola, soy Hablo');
  await expectAccessible(page);

  await say(
    page,
    'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134 para una cita de chequeo.',
  );
  await expect(yourLine(page)).toContainText('¿Hago la llamada?');
  await expect(page.getByRole('heading', { name: 'Calling la clínica Sunrise' })).toBeVisible();
  await say(page, 'Sí, por favor.');
  await expect(yourLine(page)).toContainText('Listo');
  await say(page, 'No, eso es todo, gracias.');

  // Hablo calls the clinic on line 2: phone menu, then Maya.
  await expect(habloLine(page)).toContainText('For appointments, press 1');
  await expect(page.locator('.line-panel--hablo .line--keys')).toContainText('1');
  await expect(habloLine(page)).toContainText('an AI assistant calling on behalf of Ana Ruiz');

  // The clinic needs the date of birth: Hablo calls this page.
  await expect(page.getByRole('alert')).toContainText('the other side needs an answer');
  await expect(yourLine(page)).toContainText('¿Cuál es tu fecha de nacimiento?');
  await expect(page.getByText('Hablo needs an answer from you')).toBeVisible();
  await say(page, 'Nací el 1 de febrero de 1960.');
  await expect(habloLine(page)).toContainText('The date of birth is February 1, 1960');

  // The result: the mission card and the callback.
  await expect(page.getByRole('heading', { name: 'Achieved' })).toBeVisible({ timeout: 30_000 });
  await expect(yourLine(page)).toContainText('te llamo con el resultado');
  await say(page, 'Perfecto, gracias. Adiós.');
  await expect(page.getByRole('status').filter({ hasText: 'Done' })).toBeVisible();
  await expectAccessible(page);

  // The presenter view follows the latest conversation.
  await page.goto(`/present?key=${PRESENTER_KEY}`);
  await expect(page.getByRole('heading', { name: 'Calling la clínica Sunrise' })).toBeVisible();
  await expectAccessible(page);

  // Insights count the mission, the bridged languages and the live consult (ADR 0020).
  await page.goto(`/insights?key=${PRESENTER_KEY}`);
  await expect(page.getByRole('heading', { name: 'How Hablo is doing' })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Languages bridged' })).toContainText('Spanish → English');
  await expect(
    page.getByRole('table', { name: 'Outcomes' }).getByRole('row', { name: /^Achieved/u }),
  ).toContainText(/[1-9]/u);
  await expectAccessible(page);
});

test('the clinic is busy: Hablo says when it tries again, then gets through (ADR 0021)', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await page.getByLabel('I speak').selectOption('es-MX');
  await page.getByRole('button', { name: /Call by typing/u }).click();
  await expect(yourLine(page)).toContainText('Hola, soy Hablo');
  await say(page, 'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0199 para una cita.');
  await expect(yourLine(page)).toContainText('¿Hago la llamada?');
  await say(page, 'Sí, por favor.');
  await say(page, 'No, eso es todo, gracias.');

  // First try: busy. The card says so, and when the next try is.
  await expect(page.getByRole('status').filter({ hasText: 'Waiting to try again' })).toBeVisible();
  await expect(page.getByText('Not yet: busy')).toBeVisible();
  await expect(page.getByText('Next try')).toBeVisible();
  await expectAccessible(page);

  // Second try: Maya answers, asks for the date of birth, and the booking is made.
  await expect(habloLine(page)).toContainText('an AI assistant calling on behalf of Ana Ruiz', {
    timeout: 20_000,
  });
  await expect(yourLine(page)).toContainText('¿Cuál es tu fecha de nacimiento?', { timeout: 30_000 });
  await say(page, 'Nací el 1 de febrero de 1960.');
  await expect(page.getByRole('heading', { name: 'Achieved' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('definition').filter({ hasText: /^2$/u })).toBeVisible();
});

test('calling Hablo back about a pending call cancels it (ADR 0022)', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await page.getByLabel('I speak').selectOption('es-MX');
  await page.getByRole('button', { name: /Call by typing/u }).click();
  await expect(yourLine(page)).toContainText('Hola, soy Hablo');
  await say(page, 'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0199 para una cita.');
  await expect(yourLine(page)).toContainText('¿Hago la llamada?');
  await say(page, 'Sí, por favor.');
  await say(page, 'No, eso es todo, gracias.');
  await expect(page.getByRole('status').filter({ hasText: 'Waiting to try again' })).toBeVisible();

  // The same caller calls Hablo again from this page: Hablo knows what is pending.
  await page.getByRole('button', { name: 'Call Hablo about this call' }).click();
  await expect(yourLine(page)).toContainText('Sigue pendiente tu llamada a la clínica Sunrise');
  await expectAccessible(page);
  await say(page, 'Cancélala, por favor.');
  await expect(yourLine(page)).toContainText('Listo, cancelé la llamada a la clínica Sunrise');
});

test('the keypad sends digits and hanging up ends the line', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Call by typing/u }).click();
  await expect(yourLine(page)).toContainText("Hi, I'm Hablo");
  await page.getByRole('button', { name: 'Keypad' }).click();
  for (const key of ['5', '5', '5', '#']) await page.getByRole('button', { name: key, exact: true }).click();
  await expect(yourLine(page)).toContainText('(typed on the keypad) 555');
  await page.getByRole('button', { name: 'Hang up' }).click();
  await expect(page.getByText('You are not on the line right now.')).toBeVisible();
});
