import { existsSync } from 'node:fs';

const ENV_FILE = '../../.env';

/** Points DATABASE_URL at the test database; refuses anything not named *_test, since tests wipe it. */
export function useTestDatabase(): string {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must be set and name a database ending in _test');
  }
  process.env.DATABASE_URL = url;
  return url;
}
