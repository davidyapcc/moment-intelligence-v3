import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

const ENV_FILE = '../../.env';
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

// Their own ports, so a running `pnpm dev` is not used by mistake.
const API_URL = 'http://127.0.0.1:3100';
const ADMIN_URL = 'http://127.0.0.1:3101';

const { TEST_DATABASE_URL, TEST_REDIS_URL, REDIS_URL, ADMIN_API_KEY } = process.env;
if (!TEST_DATABASE_URL || !ADMIN_API_KEY || !(TEST_REDIS_URL ?? REDIS_URL)) {
  throw new Error('The smoke test needs TEST_DATABASE_URL, ADMIN_API_KEY and REDIS_URL; see .env.example');
}

export default defineConfig({
  testDir: 'e2e',
  use: { baseURL: ADMIN_URL, trace: 'retain-on-failure' },
  webServer: [
    {
      command: 'pnpm --filter api smoke',
      env: {
        DATABASE_URL: TEST_DATABASE_URL,
        // As the API's tests do: a Redis database of their own, so a running dev app does not work these jobs.
        REDIS_URL: TEST_REDIS_URL ?? new URL('/15', REDIS_URL).toString(),
        PORT: new URL(API_URL).port,
        PROVIDER_MODE: 'stub',
        CHANNEL_MODE: 'stub',
      },
      wait: { stdout: /smoke data ready/ },
      timeout: 120_000,
    },
    {
      command: `node node_modules/next/dist/bin/next start -H 127.0.0.1 -p ${new URL(ADMIN_URL).port}`,
      env: { API_URL, ADMIN_API_KEY, NEXT_TELEMETRY_DISABLED: '1' },
      url: `${ADMIN_URL}/report`,
    },
  ],
});
