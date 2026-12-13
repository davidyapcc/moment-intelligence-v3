import { z } from 'zod';

export const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  ADMIN_API_KEY: z.string().min(32),
  PROVIDER_BASE_URL: z.url(),
  PROVIDER_ACCOUNT_ID: z.string().min(1),
  PROVIDER_SECRET: z.string().min(1),
  PROVIDER_WEBHOOK_SECRET: z.string().min(1),
  // stub: the in-memory provider for local runs, since the provider has no sandbox.
  PROVIDER_MODE: z.enum(['http', 'stub']).default('http'),
  // shortcut: only the in-memory stub adapters exist; DAV-17/DAV-18 add 'http' (the real clients) and make it the default.
  CHANNEL_MODE: z.enum(['stub']).default('stub'),
  SHOPEE_PARTNER_ID: z.string().min(1),
  SHOPEE_PARTNER_KEY: z.string().min(1),
  LAZADA_APP_KEY: z.string().min(1),
  LAZADA_APP_SECRET: z.string().min(1),
});

export type Env = z.infer<typeof envSchema>;

/** Injection token for the validated environment. */
export const ENV = Symbol('ENV');

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
