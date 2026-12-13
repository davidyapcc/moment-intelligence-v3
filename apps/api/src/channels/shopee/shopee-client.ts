import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { type RefreshedToken, withShopToken } from '../shop-token.js';
import { signRequest } from './shopee-signing.js';

/** One Shopee shop: the partner app's credentials and the shop the adapter serves. */
export interface ShopeeConfig {
  baseUrl: string;
  partnerId: string;
  partnerKey: string;
  shopId: string;
}

/**
 * A failed Shopee call. Retry a retryable error later; a permanent one repeats identically
 * (bad parameters, auth, a listing Shopee refuses) and needs a person or a code change.
 */
export class ShopeeError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    /** Shopee's `error` string, e.g. "error_param", when it sent one. */
    readonly code?: string,
    /** A Shopee item this failed call left created but unfinished: store it and publish again with it. */
    readonly externalItemId?: string,
  ) {
    super(message);
    this.name = 'ShopeeError';
  }
}

export interface ShopeeRequest {
  method: 'GET' | 'POST';
  /** Business parameters of a GET; values are sent as given (lists comma-joined by the caller). */
  query?: Record<string, string | number>;
  /** JSON body of a POST. */
  body?: object;
  /** Multipart body (media_space/upload_image). */
  form?: FormData;
}

const envelopeSchema = z.object({ error: z.string().optional(), message: z.string().optional() }).loose();
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expire_in: z.number().int().positive(),
});

const DEFAULT_TIMEOUT_MS = 10_000;
// DG16: rate limiting answers error_rate_limit (or HTTP 429); error_limit is the daily quota,
// which resets at 00:00 UTC+8. Both pass, so both are retried with backoff.
export const RETRYABLE_ERRORS = new Set(['error_rate_limit', 'error_limit']);
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

/** Shopee Open Platform v2 over HTTP: signing, the shop's token, and the error envelope. */
export class ShopeeClient {
  private readonly baseUrl: string;

  constructor(
    private readonly config: ShopeeConfig,
    private readonly prisma: PrismaClient,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
  }

  /** The shop's current access token, refreshed first when it is about to expire. */
  accessToken(): Promise<string> {
    return withShopToken(this.prisma, 'SHOPEE', this.config.shopId, (refreshToken, signal) => this.refreshToken(refreshToken, signal));
  }

  /**
   * A shop API call; resolves with the envelope's `response`. Pass accessToken() when a failure to get the
   * token must be told apart from a failure of the call itself.
   */
  async shopCall(path: string, request: ShopeeRequest, token?: string): Promise<unknown> {
    const accessToken = token ?? (await this.accessToken());
    const envelope = await this.send(path, request, { accessToken, shopId: this.config.shopId });
    return envelope.response;
  }

  /** A call signed as a public API (no shop token), such as media_space/upload_image; resolves with `response`. */
  async publicCall(path: string, request: ShopeeRequest): Promise<unknown> {
    const envelope = await this.send(path, request);
    return envelope.response;
  }

  /** auth/token/get: trades the code from the authorization redirect for the shop's first tokens. */
  async tokenFromCode(code: string): Promise<RefreshedToken> {
    return this.tokenCall('/api/v2/auth/token/get', { code });
  }

  /** auth/access_token/get: the returned refresh token replaces the one sent, which is now spent (single use). */
  async refreshToken(refreshToken: string, signal?: AbortSignal): Promise<RefreshedToken> {
    return this.tokenCall('/api/v2/auth/access_token/get', { refresh_token: refreshToken }, signal);
  }

  /**
   * Stores the tokens of a newly authorized shop, so withShopToken can use and refresh them.
   * Called with the `code` from the authorization redirect (the authorization page itself is out of scope).
   */
  async authorizeShop(code: string): Promise<void> {
    const token = await this.tokenFromCode(code);
    const data = {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      accessTokenExpiresAt: new Date(Date.now() + token.expiresInSeconds * 1000),
    };
    await this.prisma.channelCredential.upsert({
      where: { channel_shopId: { channel: 'SHOPEE', shopId: this.config.shopId } },
      create: { channel: 'SHOPEE', shopId: this.config.shopId, ...data },
      update: data,
    });
  }

  private async tokenCall(path: string, body: object, signal?: AbortSignal): Promise<RefreshedToken> {
    const ids = { partner_id: Number(this.config.partnerId), shop_id: Number(this.config.shopId) };
    // The token endpoints answer at the top level, not under `response` (DG20).
    const envelope = await this.send(path, { method: 'POST', body: { ...body, ...ids } }, undefined, signal);
    const token = parseResponse(tokenSchema, envelope, path);
    return { accessToken: token.access_token, refreshToken: token.refresh_token, expiresInSeconds: token.expire_in };
  }

  /** Signs, sends and unwraps one call. Throws ShopeeError, retryable or not (see RETRYABLE_ERRORS). */
  private async send(
    path: string,
    request: ShopeeRequest,
    shop?: { accessToken: string; shopId: string },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const timestamp = Math.floor(Date.now() / 1000);
    const query = new URLSearchParams({
      partner_id: this.config.partnerId,
      timestamp: String(timestamp),
      ...(shop && { access_token: shop.accessToken, shop_id: shop.shopId }),
      sign: signRequest(this.config.partnerKey, this.config.partnerId, path, timestamp, shop),
    });
    for (const [name, value] of Object.entries(request.query ?? {})) query.set(name, String(value));

    let status: number;
    let text: string;
    try {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const response = await fetch(`${this.baseUrl}${path}?${query}`, {
        method: request.method,
        ...(request.body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request.body) }),
        ...(request.form && { body: request.form }),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw new ShopeeError(`Shopee ${path} failed: ${error instanceof Error ? error.message : String(error)}`, true);
    }

    const envelope = envelopeSchema.safeParse(parseJson(text));
    const code = envelope.success ? envelope.data.error : undefined;
    const isRetryable = status === HTTP_TOO_MANY_REQUESTS || status >= HTTP_SERVER_ERROR || RETRYABLE_ERRORS.has(code ?? '');
    if (code) throw new ShopeeError(`Shopee ${path}: ${code} ${envelope.data?.message ?? ''}`.trim(), isRetryable, code);
    if (status < 200 || status >= 300) {
      // A bare 429 is the rate limit too, so it gets the same code.
      const limit = status === HTTP_TOO_MANY_REQUESTS ? 'error_rate_limit' : undefined;
      throw new ShopeeError(`Shopee ${path} returned HTTP ${status}`, isRetryable, limit);
    }
    if (!envelope.success) throw new ShopeeError(`Shopee ${path} sent a body that is not a JSON object`, false);
    return envelope.data;
  }
}

/**
 * Validates a response. A shape we do not expect is permanent: the same call returns it again,
 * and a write (add_item) may already have happened, so retrying could repeat it.
 */
export function parseResponse<T>(schema: z.ZodType<T>, data: unknown, path: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ShopeeError(`Shopee ${path} sent an unexpected response: ${z.prettifyError(result.error)}`, false);
  }
  return result.data;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
