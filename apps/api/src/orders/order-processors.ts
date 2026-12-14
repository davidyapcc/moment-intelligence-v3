import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { UnrecoverableError, type Job } from 'bullmq';
import { DELIVERIES_QUEUE, ORDERS_QUEUE, PURCHASES_QUEUE, type OutboxPayloads } from '../queue/outbox.js';
import { EsimDelivery } from './esim-delivery.js';
import { EsimPurchases } from './esim-purchases.js';
import { MarketplaceReturns } from '../refunds/marketplace-returns.js';
import { MarketplaceOrders } from './marketplace-orders.js';

export const POLL_JOB = 'poll-orders';
const MAX_PURCHASE_BACKOFF_MS = 10 * 60 * 1_000;

/** Pushed orders and returns to fetch, and the repeating poll. */
// Several at once, so a long poll does not hold pushes back; OrderIntake locks the order row.
@Processor(ORDERS_QUEUE, { concurrency: 5 })
export class OrdersProcessor extends WorkerHost {
  private readonly logger = new Logger(OrdersProcessor.name);

  constructor(
    private readonly orders: MarketplaceOrders,
    private readonly returns: MarketplaceReturns,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === POLL_JOB) return this.orders.poll();
    if (job.name === 'fetch-return') return this.returns.handlePush(job.data as OutboxPayloads['fetch-return']);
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

/** One eSIM delivery per job. */
@Processor(DELIVERIES_QUEUE, { concurrency: 5 })
export class DeliveriesProcessor extends WorkerHost {
  private readonly logger = new Logger(DeliveriesProcessor.name);

  constructor(private readonly delivery: EsimDelivery) {
    super();
  }

  async process(job: Job<OutboxPayloads['deliver-esim']>): Promise<void> {
    try {
      await this.delivery.deliver(job.data.esimId);
    } catch (error) {
      // A channel refusal a retry cannot fix: stop, or the buyer gets the message again on every attempt.
      if ((error as { retryable?: boolean }).retryable === false) throw new UnrecoverableError((error as Error).message);
      throw error;
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(`Delivering eSIM ${job?.data.esimId} failed on attempt ${job?.attemptsMade}: ${error.message}`);
  }
}
