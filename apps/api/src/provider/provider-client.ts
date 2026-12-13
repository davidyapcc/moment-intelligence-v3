import { z } from 'zod';

/** Injection token for the provider client (HTTP in production, stub in tests and local runs). */
export const PROVIDER_CLIENT = Symbol('PROVIDER_CLIENT');

// The provider may send null for what it has not filled in yet (e.g. qrCode before the eSIM is issued).
export const orderInfoSchema = z.object({
  orderNo: z.string().min(1),
  channelOrderNo: z.string(),
  productCode: z.string().nullish(),
  orderType: z.string().nullish(),
  orderStatus: z.string().nullish(),
  profileStatus: z.string().nullish(),
  qrCode: z.string().nullish(),
  latestActivationTime: z.string().nullish(),
  createdTime: z.string().nullish(),
  cardInfo: z
    .object({ iccid: z.string().nullish(), imsi: z.string().nullish(), msisdn: z.string().nullish() })
    .nullish(),
});

/** One provider order (§5.2 OrderInfo); unknown fields are dropped. */
export type ProviderOrder = z.infer<typeof orderInfoSchema>;

/** At least one of orderNo / channelOrderNo (the spec's iccid lookup is not needed yet). */
export type FindOrdersQuery = { orderNo: string; channelOrderNo?: string } | { orderNo?: string; channelOrderNo: string };

export interface ProviderClient {
  /** Buys one eSIM (§5.1). Resolves with the provider orderNo; the eSIM itself arrives on the order-created webhook. */
  createOrder(productCode: string, channelOrderNo: string, idempotencyKey: string): Promise<string>;
  /** Looks orders up for reconciliation (§5.2). */
  findOrders(query: FindOrdersQuery): Promise<ProviderOrder[]>;
}

/**
 * A failed provider call. Workers retry a retryable error with the same idempotency key;
 * a permanent one fails the provider purchase (ADR 0002), and buying again needs a new key.
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code?: string,
    readonly subCode?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

// Business errors of order/create that a retry cannot fix (§5.1).
const PERMANENT_SUB_CODES = new Set(['4001', '4009', '4010', '4013', '5013']);
// Request errors that repeat identically on retry (§1): bad parameter, bad page, no permission.
const PERMANENT_CODES = new Set(['1003', '1004', '2001']);

/**
 * Maps a non-success envelope to an error. Anything not known to be permanent is retryable:
 * the spec says to retry unknown errors with the same idempotency key, which cannot buy twice,
 * while a wrong "permanent" would buy again under a new key.
 */
export function errorFromEnvelope(code: string, msg: string, subCode = '', subMsg = ''): ProviderError {
  const isPermanent = PERMANENT_CODES.has(code) || (code === '5000' && PERMANENT_SUB_CODES.has(subCode));
  const detail = subCode ? `${code}/${subCode} ${subMsg || msg}` : `${code} ${msg}`;
  return new ProviderError(`Provider error ${detail}`.trim(), !isPermanent, code, subCode || undefined);
}
