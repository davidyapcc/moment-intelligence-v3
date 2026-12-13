import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { ORDERS_QUEUE, PURCHASES_QUEUE, type OutboxPayloads } from '../queue/outbox.js';
import { EsimPurchases } from './esim-purchases.js';
import { MarketplaceOrders } from './marketplace-orders.js';

export const POLL_JOB = 'poll-orders';
const MAX_PURCHASE_BACKOFF_MS = 10 * 60 * 1_000;

/** Pushed orders to fetch, and the repeating poll. */
// Several at once, so a long poll does not hold pushes back; OrderIntake locks the order row.
@Processor(ORDERS_QUEUE, { concurrency: 5 })
export class OrdersProcessor extends WorkerHost {
  private readonly logger = new Logger(OrdersProcessor.name);

  constructor(private readonly orders: MarketplaceOrders) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === POLL_JOB) return this.orders.poll();
    return this.orders.handlePush(job.data as OutboxPayloads['fetch-order']);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(`Job ${job?.name} ${job?.id} failed: ${error.message}`);
  }
}

/** One eSIM purchase per job. */
@Processor(PURCHASES_QUEUE, {
  settings: {
    backoffStrategy: (attemptsMade: number, _type?: string, _error?: Error, job?: { opts: { backoff?: unknown } }) => {
      const { delay } = job!.opts.backoff as { delay: number };
      return Math.min(delay * 2 ** (attemptsMade - 1), MAX_PURCHASE_BACKOFF_MS);
    },
  },
})
export class PurchasesProcessor extends WorkerHost {
  private readonly logger = new Logger(PurchasesProcessor.name);

  constructor(private readonly purchases: EsimPurchases) {
    super();
  }

  async process(job: Job<OutboxPayloads['buy-esim']>): Promise<void> {
    await this.purchases.buy(job.data.esimId);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Buying eSIM ${job?.data.esimId} failed on attempt ${job?.attemptsMade}: ${error.message}`);
  }
}
