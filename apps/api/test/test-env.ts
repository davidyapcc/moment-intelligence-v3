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
  // Tests queue jobs, so they keep to their own Redis database: a running dev app must not work them.
  process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? new URL('/15', process.env.REDIS_URL).toString();
  return url;
}
