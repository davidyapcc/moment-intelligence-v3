import { expect, test } from '@playwright/test';

// The admin has no login: refusing other Host names (src/proxy.ts) is what stops DNS rebinding.
test('refuses a request under a host name that is not this machine', async ({ request }) => {
  const response = await request.get('/report', { headers: { host: 'evil.test:3101' } });

  expect(response.status()).toBe(403);
});
