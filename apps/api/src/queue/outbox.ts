import type { JobsOptions } from 'bullmq';
import type { MarketplaceChannel } from '../channels/channel-adapters.js';
import type { Prisma } from '../generated/prisma/client.js';
import { LISTING_PRICES_CHANGED } from '../pricing/outbox-types.js';

export const ORDERS_QUEUE = 'orders';
export const PURCHASES_QUEUE = 'purchases';
export const DELIVERIES_QUEUE = 'deliveries';
/** The repeating settlement sync, and one more sync of an order after a marketplace refund. */
export const SETTLEMENTS_QUEUE = 'settlements';
/** One queue per marketplace, worked one job at a time, so two jobs for a listing never overlap (ADR 0014). */
export const LISTING_QUEUES: Record<MarketplaceChannel, string> = { SHOPEE: 'listings-shopee', LAZADA: 'listings-lazada' };
export const PUBLISH_LISTING = 'publish-listing';

const RETRY_DELAY_MS = 5_000;

/** Outbox message types and what each carries (ADR 0003). */
export interface OutboxPayloads {
  'fetch-order': { channel: MarketplaceChannel; externalOrderId: string; inboundEventId: number };
  'fetch-return': { channel: MarketplaceChannel; externalRefundId: string; inboundEventId: number };
  'buy-esim': { esimId: number };
  'deliver-esim': { esimId: number };
  'resync-settlement': { orderId: number };
  [PUBLISH_LISTING]: { listingId: number };
  [LISTING_PRICES_CHANGED]: { listingId: number };
}

export type OutboxType = keyof OutboxPayloads;

// 8 attempts, 30 s doubling: about an hour in all (ADR 0014).
const LISTING_JOB: JobsOptions = { attempts: 8, backoff: { type: 'exponential', delay: 30_000 } };

/**
 * Where the relay sends each type. A type with no route stays PENDING until a slice adds one; one with no
 * queue of its own goes to the queue of its listing's channel.
 */
export const OUTBOX_ROUTES: Record<OutboxType, { queue?: string; job: JobsOptions }> = {
  // The 10-minute poll is the backstop once these attempts run out.
  'fetch-order': { queue: ORDERS_QUEUE, job: { attempts: 5, backoff: { type: 'exponential', delay: RETRY_DELAY_MS } } },
  // 30 s doubling, about an hour: time for the order poll to bring in an order the return beat here.
  'fetch-return': { queue: ORDERS_QUEUE, job: { attempts: 8, backoff: { type: 'exponential', delay: 30_000 } } },
  // Giving up would strand the eSIM, and failing it could buy twice later, so it retries for about
  // a week with the same idempotency key (the worker caps the delay).
  'buy-esim': { queue: PURCHASES_QUEUE, job: { attempts: 1_000, backoff: { type: 'custom', delay: RETRY_DELAY_MS } } },
  // shortcut: about 40 minutes of retries, each sending the message again, then the eSIM stays ISSUED
  // (listed by GET /admin/esims?status=ISSUED); add a sweeper or a redeliver action if that happens.
  'deliver-esim': { queue: DELIVERIES_QUEUE, job: { attempts: 10, backoff: { type: 'exponential', delay: RETRY_DELAY_MS } } },
  // shortcut: one fetch after the refund, retried for about an hour. A platform that books the refund later,
  // or is down longer, is missed once figures are final; add a delayed second fetch if that happens.
  'resync-settlement': { queue: SETTLEMENTS_QUEUE, job: { attempts: 8, backoff: { type: 'exponential', delay: 30_000 } } },
  [PUBLISH_LISTING]: { job: LISTING_JOB },
  [LISTING_PRICES_CHANGED]: { job: LISTING_JOB },
};

/** Writes work into the outbox; call it in the transaction that causes the work. */
export async function writeOutbox<T extends OutboxType>(
  tx: Prisma.TransactionClient,
  type: T,
  payloads: OutboxPayloads[T][],
): Promise<void> {
  await tx.outboxMessage.createMany({ data: payloads.map((payload) => ({ type, payload: { ...payload } })) });
}
