import { readFileSync } from 'node:fs';
import { parseEnv as parseDotenv } from 'node:util';
import { parseEnv } from './env.js';

const VALID = {
  DATABASE_URL: 'postgresql://esim:esim@localhost:5435/esim',
  REDIS_URL: 'redis://localhost:6380',
  ADMIN_API_KEY: 'k'.repeat(32),
  PROVIDER_BASE_URL: 'https://provider.example.com/openapi',
  PROVIDER_ACCOUNT_ID: 'account',
  PROVIDER_SECRET: 'secret',
  PROVIDER_WEBHOOK_SECRET: 'webhook-secret',
  SHOPEE_PARTNER_ID: 'partner',
  SHOPEE_PARTNER_KEY: 'key',
  LAZADA_APP_KEY: 'app',
  LAZADA_APP_SECRET: 'secret',
};

describe('parseEnv', () => {
  it('accepts a complete environment and defaults PORT', () => {
    expect(parseEnv(VALID)).toMatchObject({ PORT: 3000, REDIS_URL: VALID.REDIS_URL });
  });

  it('names every invalid variable', () => {
    const { DATABASE_URL: _, ...withoutDb } = VALID;
    expect(() => parseEnv({ ...withoutDb, ADMIN_API_KEY: 'short' })).toThrow(/DATABASE_URL[\s\S]*ADMIN_API_KEY|ADMIN_API_KEY[\s\S]*DATABASE_URL/);
  });

  it('needs LAZADA_SELLER_ID only when CHANNEL_MODE=http', () => {
    expect(parseEnv(VALID).CHANNEL_MODE).toBe('stub');
    expect(() => parseEnv({ ...VALID, CHANNEL_MODE: 'http' })).toThrow(/Required when CHANNEL_MODE=http[\s\S]*LAZADA_SELLER_ID/);
    expect(parseEnv({ ...VALID, CHANNEL_MODE: 'http', LAZADA_SELLER_ID: '2002' }).LAZADA_SELLER_ID).toBe('2002');
  });

  it('accepts .env.example as shipped, so a fresh copy starts', () => {
    const example = parseDotenv(readFileSync(new URL('../../../../.env.example', import.meta.url), 'utf8'));

    expect(() => parseEnv(example)).not.toThrow();
  });
});
