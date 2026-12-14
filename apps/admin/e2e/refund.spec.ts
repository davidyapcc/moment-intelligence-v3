import { expect, test } from '@playwright/test';

// The smoke server (apps/api/src/demo/smoke-server.ts) leaves one website refund waiting.
test('approves a refund, then records its provider credit', async ({ page }) => {
  const received: Promise<string>[] = [];
  page.on('response', (response) => void received.push(response.text().catch(() => '')));

  await page.goto('/refunds');
  const waiting = page.getByRole('region', { name: 'Waiting for a decision' });
  // A refused amount stays in the field, so the next click cannot send the default by surprise.
  const amount = waiting.getByLabel('Buyer gets back (MYR)');
  const paid = await amount.inputValue();
  await amount.fill('99999');
  await waiting.getByRole('button', { name: 'Approve' }).click();
  await expect(waiting.getByRole('alert')).toContainText('The buyer paid');
  await expect(amount).toHaveValue('99999');

  await amount.fill(paid);
  await waiting.getByRole('button', { name: 'Approve' }).click();
  await expect(waiting.getByText('Nothing is waiting.')).toBeVisible();
  // The row is gone, the confirmation is not.
  await expect(page.getByRole('status')).toHaveText(`Approved MYR ${paid}`);

  const credits = page.getByRole('region', { name: 'Awaiting provider credit' });
  await credits.getByLabel('Provider credit (USD)').fill('999');
  await credits.getByRole('button', { name: 'Record credit' }).click();
  await expect(credits.getByRole('alert')).toContainText('The eSIM cost');

  await credits.getByLabel('Provider credit (USD)').fill('1.00');
  await credits.getByRole('button', { name: 'Record credit' }).click();
  await expect(credits.getByText('Nothing is waiting.')).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Credit recorded');

  await page.getByRole('link', { name: 'Orders' }).click();
  await page.getByRole('link', { name: /^DEMO-/ }).click();
  const profit = page.getByRole('region', { name: 'Profit' });
  await expect(profit.getByRole('cell', { name: /Buyer refund/ })).toBeVisible();
  await expect(profit.getByRole('cell', { name: 'USD 1.00' })).toBeVisible();

  // Nothing sent to the browser carries the admin key.
  expect((await Promise.all(received)).join('')).not.toContain(process.env.ADMIN_API_KEY);
});
