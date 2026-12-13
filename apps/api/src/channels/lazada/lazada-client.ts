import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type { RefreshedToken } from '../shop-token.js';
import { signLazadaRequest, verifyLazadaPush } from './lazada-signing.js';

// docs/research/lazada-open-platform.md: hosts, envelope, errors and rate limits.
export const LAZADA_MY_API_URL = 'https://api.lazada.com.my/rest';
export const LAZADA_AUTH_URL = 'https://auth.lazada.com/rest';

const DEFAULT_TIMEOUT_MS = 10_000;
// Below this much refresh-token life left, warn: refreshing never extends it, and after it the seller must authorize again.
const REFRESH_DEADLINE_WARNING_SECONDS = 7 * 24 * 3600;
// Per-API QPS and daily limits (FAQ DOC 239755): Lazada asks callers to back off and try again.
export const RATE_LIMIT_CODES = new Set(['ApiCallLimit', 'AppApiCallLimit', 'SellerCallLimit', 'SYS_REQUEST_TOO_FAST']);

/** Lazada sends numbers as strings in some responses and numbers in others. */
export const lazadaNumber = z.union([z.number(), z.string().trim().min(1)]).pipe(z.coerce.number()).pipe(z.number().finite());
/** Ids as strings; numeric ids must be safe integers, or JSON.parse has already rounded them. */
export const lazadaId = z.union([z.string().trim().min(1), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)]).transform(String);

const envelopeSchema = z.looseObject({
  code: z.union([z.string(), z.number()]).transform(String),
  type: z.string().nullish(),
  message: z.string().nullish(),
  request_id: z.string().nullish(),
});

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: lazadaNumber.pipe(z.number().positive()),
  refresh_expires_in: lazadaNumber.pipe(z.number().nonnegative()),
  country_user_info_list: z.array(z.object({ country: z.string(), seller_id: lazadaId })).optional(),
  // DOC 108260 spells the list without "_list".
  country_user_info: z.array(z.object({ country: z.string(), seller_id: lazadaId })).optional(),
});

/** A token response; both lifetimes come from Lazada, never constants (ADR 0010 rule 4). */
export interface LazadaToken extends RefreshedToken {
  refreshExpiresInSeconds: number;
  /** The Malaysian seller id, the ChannelCredential shopId; null if the response names no MY seller. */
  sellerId: string | null;
}

/**
 * A failed Lazada call. A retryable one (rate limit, 5xx, timeout, network, malformed reply,
 * a Lazada-side ISP error) may succeed if tried again later; a permanent one will not.
 */
export class LazadaError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code?: string,
    readonly type?: string,
  ) {
    super(message);
    this.name = 'LazadaError';
  }
}

export interface LazadaClientOptions {
  appKey: string;
  appSecret: string;
  apiUrl?: string;
  authUrl?: string;
  timeoutMs?: number;
}

type Method = 'GET' | 'POST';
type Params = Record<string, string>;

/** Signs and sends Lazada Open Platform calls and unwraps their envelope. */
export class LazadaClient {
  private readonly logger = new Logger(LazadaClient.name);
  private readonly apiUrl: string;
  private readonly authUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: LazadaClientOptions) {
    this.apiUrl = (options.apiUrl ?? LAZADA_MY_API_URL).replace(/\/+$/, '');
    this.authUrl = (options.authUrl ?? LAZADA_AUTH_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** A seller API call; resolves with the whole response body once its code is "0". */
  call(method: Method, path: string, params: Params, accessToken: string): Promise<Record<string, unknown>> {
    return this.send(this.apiUrl, method, path, params, accessToken);
  }

  verifyPush(rawBody: Buffer, authorization: unknown): boolean {
    return verifyLazadaPush(rawBody, authorization, this.options.appKey, this.options.appSecret);
  }

  /** Exchanges a seller's authorization code (single use, 30 minutes) for tokens. */
  async createToken(code: string): Promise<LazadaToken> {
    return this.token('/auth/token/create', { code });
  }

  /** The RefreshShopToken for withShopToken; `signal` aborts the call before the lock's transaction ends. */
  async refreshToken(refreshToken: string, signal?: AbortSignal): Promise<LazadaToken> {
    const token = await this.token('/auth/token/refresh', { refresh_token: refreshToken }, signal);
    // Refreshes happen once per access-token life, so warn if the next one may come too late.
    if (token.refreshExpiresInSeconds < token.expiresInSeconds + REFRESH_DEADLINE_WARNING_SECONDS) {
      const hours = Math.floor(token.refreshExpiresInSeconds / 3600);
      this.logger.warn(`Lazada refresh token for seller ${token.sellerId ?? '?'} ends in ${hours} h; the seller must authorize again before then`);
    }
    return token;
  }

  private async token(path: string, params: Params, signal?: AbortSignal): Promise<LazadaToken> {
    const body = await this.send(this.authUrl, 'POST', path, params, undefined, signal);
    const token = parseLazada(tokenSchema, body, path);
    const sellers = token.country_user_info_list ?? token.country_user_info ?? [];
    // Only a Malaysian seller: tokens of another country would be stored as the MY shop.
    const seller = sellers.find((s) => s.country.toLowerCase() === 'my');
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresInSeconds: token.expires_in,
      refreshExpiresInSeconds: token.refresh_expires_in,
      sellerId: seller?.seller_id ?? null,
    };
  }

  private async send(
    baseUrl: string,
    method: Method,
    path: string,
    params: Params,
    accessToken?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const system: Params = {
      app_key: this.options.appKey,
      timestamp: String(Date.now()),
      sign_method: 'sha256',
      ...(accessToken && { access_token: accessToken }),
    };
    const sign = signLazadaRequest(path, { ...params, ...system }, this.options.appSecret);
    // As Lazada's SDKs do: system parameters in the query, business parameters in the body of a POST.
    const query = new URLSearchParams(method === 'GET' ? { ...params, ...system, sign } : { ...system, sign });
    const timeout = AbortSignal.timeout(this.timeoutMs);

    let status: number;
    let text: string;
    try {
      const response = await fetch(`${baseUrl}${path}?${query}`, {
        method,
        ...(method === 'POST' && { body: new URLSearchParams(params) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw new LazadaError(`Lazada ${path} failed: ${error instanceof Error ? error.message : String(error)}`, true);
    }

    if (status >= 500) throw new LazadaError(`Lazada ${path} returned HTTP ${status}`, true);
    const envelope = envelopeSchema.safeParse(parseJson(text));
    if (!envelope.success) {
      const retryable = status < 400 || status === 429;
      // A bare 429 is the rate limit too, so it gets a rate-limit code.
      const limit = status === 429 ? 'ApiCallLimit' : undefined;
      throw new LazadaError(`Lazada ${path} sent an unexpected response (HTTP ${status})`, retryable, limit);
    }
    const { code, type, message, request_id } = envelope.data;
    if (code !== '0') {
      const retryable = RATE_LIMIT_CODES.has(code) || type === 'ISP';
      const detail = `${type ?? 'error'} ${code} ${message ?? ''}`.trim();
      throw new LazadaError(`Lazada ${path}: ${detail} (request ${request_id ?? '?'})`, retryable, code, type ?? undefined);
    }
    return envelope.data;
  }
}

/** Validates part of a successful response; a shape we cannot read is treated like a garbled reply. */
export function parseLazada<T>(schema: z.ZodType<T>, value: unknown, path: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new LazadaError(`Lazada ${path} sent an unexpected response: ${z.prettifyError(result.error)}`, true);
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
