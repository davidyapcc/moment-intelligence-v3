import { z } from 'zod';
import type { Env } from '../config/env.js';
import {
  errorFromEnvelope,
  type FindOrdersQuery,
  orderInfoSchema,
  type ProviderClient,
  ProviderError,
  type ProviderOrder,
} from './provider-client.js';

const envelopeSchema = z.object({
  code: z.string(),
  msg: z.string().nullish(),
  subCode: z.string().nullish(),
  subMsg: z.string().nullish(),
  data: z.unknown().optional(),
});
const tokenSchema = z.object({ accessToken: z.string().min(1), expires: z.number().positive() });
const createdSchema = z.object({ orderNo: z.string().min(1) });
const ordersSchema = z.object({ list: z.array(orderInfoSchema) });

const DEFAULT_TIMEOUT_MS = 10_000;
// Fetch a new token this long before the old one expires, so no call goes out with a dying token.
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
// "Token invalid or expired" and "token unknown" (§1): get a new token and try once more.
const TOKEN_REJECTED_CODES = new Set(['2003', '2004']);

type ProviderEnv = Pick<Env, 'PROVIDER_BASE_URL' | 'PROVIDER_ACCOUNT_ID' | 'PROVIDER_SECRET'>;

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

/** The provider's HTTP API (docs/provider-api.md). */
export class HttpProviderClient implements ProviderClient {
  private readonly baseUrl: string;
  // shortcut: the token is cached per process, so each worker process fetches its own; move it to Redis if the provider limits tokens.
  private token?: CachedToken;
  private pendingToken?: Promise<CachedToken>;

  constructor(
    private readonly env: ProviderEnv,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    this.baseUrl = env.PROVIDER_BASE_URL.replace(/\/+$/, '');
  }

  async createOrder(productCode: string, channelOrderNo: string, idempotencyKey: string): Promise<string> {
    const data = await this.call('/eSIMApi/v2/order/create', { productCode, channelOrderNo, idempotencyKey });
    return parseData(createdSchema, data, 'order/create').orderNo;
  }

  async findOrders(query: FindOrdersQuery): Promise<ProviderOrder[]> {
    const data = await this.call('/eSIMApi/v2/order/orders', query);
    return parseData(ordersSchema, data, 'order/orders').list;
  }

  /** An authorised call; a rejected token is replaced once, then the error is the caller's. */
  private async call(path: string, body: object): Promise<unknown> {
    const accessToken = await this.accessToken();
    try {
      return await this.post(path, body, accessToken);
    } catch (error) {
      if (!(error instanceof ProviderError && TOKEN_REJECTED_CODES.has(error.code ?? ''))) throw error;
      if (this.token?.accessToken === accessToken) this.token = undefined;
      return this.post(path, body, await this.accessToken());
    }
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.accessToken;
    // Concurrent callers share one token request.
    this.pendingToken ??= this.fetchToken().finally(() => {
      this.pendingToken = undefined;
    });
    this.token = await this.pendingToken;
    return this.token.accessToken;
  }

  private async fetchToken(): Promise<CachedToken> {
    let data: unknown;
    try {
      data = await this.post('/oauth/token', {
        accountId: this.env.PROVIDER_ACCOUNT_ID,
        secret: this.env.PROVIDER_SECRET,
      });
    } catch (error) {
      // No order reached the provider, so a refused login (wrong secret, blocked account) must
      // never fail a purchase for good; the worker retries until the config is fixed.
      if (error instanceof ProviderError && !error.retryable) {
        throw new ProviderError(error.message, true, error.code, error.subCode);
      }
      throw error;
    }
    const { accessToken, expires } = parseData(tokenSchema, data, 'oauth/token');
    return { accessToken, expiresAt: Date.now() + expires * 1000 - TOKEN_EXPIRY_MARGIN_MS };
  }

  /** POSTs and unwraps the envelope. Timeouts, network errors and malformed replies are retryable. */
  private async post(path: string, body: object, accessToken?: string): Promise<unknown> {
    let status: number;
    let text: string;
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw new ProviderError(`Provider ${path} failed: ${error instanceof Error ? error.message : String(error)}`, true);
    }

    // The spec does not say which HTTP status errors come with (a 401 may carry code 2003),
    // so a readable error code wins over the status.
    const envelope = envelopeSchema.safeParse(parseJson(text));
    if (envelope.success && envelope.data.code !== '0000') {
      const { code, msg, subCode, subMsg } = envelope.data;
      throw errorFromEnvelope(code, msg ?? '', subCode ?? '', subMsg ?? '');
    }
    if (status < 200 || status >= 300) throw new ProviderError(`Provider ${path} returned HTTP ${status}`, true);
    if (!envelope.success) {
      throw new ProviderError(`Provider ${path} sent an unexpected response: ${z.prettifyError(envelope.error)}`, true);
    }
    return envelope.data.data;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseData<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ProviderError(`Provider ${what} sent an unexpected response: ${z.prettifyError(result.error)}`, true);
  }
  return result.data;
}
