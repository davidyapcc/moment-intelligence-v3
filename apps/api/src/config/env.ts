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
  // http: the real Lazada client (DAV-18); Shopee stays the stub until DAV-17.
  // shortcut: defaults to stub until both real clients exist; then make http the default.
  CHANNEL_MODE: z.enum(['stub', 'http']).default('stub'),
  SHOPEE_PARTNER_ID: z.string().min(1),
  SHOPEE_PARTNER_KEY: z.string().min(1),
  LAZADA_APP_KEY: z.string().min(1),
  LAZADA_APP_SECRET: z.string().min(1),
  // The seller whose ChannelCredential the Lazada client uses; required when CHANNEL_MODE=http.
  LAZADA_SELLER_ID: z.string().min(1).optional(),
}).superRefine((env, ctx) => {
  if (env.CHANNEL_MODE === 'http' && !env.LAZADA_SELLER_ID) {
    ctx.addIssue({ code: 'custom', path: ['LAZADA_SELLER_ID'], message: 'Required when CHANNEL_MODE=http' });
  }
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
