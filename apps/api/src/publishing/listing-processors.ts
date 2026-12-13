import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { LISTING_QUEUES, PUBLISH_LISTING } from '../queue/outbox.js';
import { isRetryable, ListingSync } from './listing-sync.js';

/** A publish or a price push for one listing; each marketplace queue has one of these. */
@Injectable()
abstract class ListingsProcessor extends WorkerHost {
  private readonly logger = new Logger('ListingsProcessor');

  constructor(private readonly sync: ListingSync) {
    super();
  }

  async process(job: Job<{ listingId: number }>): Promise<void> {
    const { listingId } = job.data;
    const kind = job.name === PUBLISH_LISTING ? 'publish' : 'push';
    try {
      await (kind === 'publish' ? this.sync.publish(listingId) : this.sync.pushPrices(listingId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const canRetry = isRetryable(error);
      // Never let a failed write here turn a permanent error into a retry: it could create the item twice.
      await this.sync
        .recordFailure(kind, listingId, message, !canRetry || job.attemptsMade + 1 >= job.opts.attempts!)
        .catch((writeError: unknown) => this.logger.error(`Could not record the ${kind} failure of listing ${listingId}`, writeError));
      throw canRetry ? error : new UnrecoverableError(message);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`${job?.name} of listing ${job?.data.listingId} failed on attempt ${job?.attemptsMade}: ${error.message}`);
  }
}

// One at a time; PublishingModule also makes that hold across instances.
@Processor(LISTING_QUEUES.SHOPEE, { concurrency: 1 })
export class ShopeeListingsProcessor extends ListingsProcessor {}

@Processor(LISTING_QUEUES.LAZADA, { concurrency: 1 })
export class LazadaListingsProcessor extends ListingsProcessor {}
