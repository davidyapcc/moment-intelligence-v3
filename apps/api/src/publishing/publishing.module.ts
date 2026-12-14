import { InjectQueue } from '@nestjs/bullmq';
import { Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { LISTING_QUEUES } from '../queue/outbox.js';
import { QueueModule } from '../queue/queue.module.js';
import { AdminListingsController } from './admin-listings.controller.js';
import { LazadaListingsProcessor, ShopeeListingsProcessor } from './listing-processors.js';
import { ListingSync } from './listing-sync.js';
import { WebsiteListingsController } from './website-listings.controller.js';

/** Shows listings, publishes them to Shopee and Lazada and pushes their price changes (ADR 0014). */
@Module({
  imports: [QueueModule],
  controllers: [AdminListingsController, WebsiteListingsController],
  providers: [ListingSync, ShopeeListingsProcessor, LazadaListingsProcessor],
})
export class PublishingModule implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(LISTING_QUEUES.SHOPEE) private readonly shopee: Queue,
    @InjectQueue(LISTING_QUEUES.LAZADA) private readonly lazada: Queue,
  ) {}

  /** One job at a time per channel, however many instances run. */
  async onApplicationBootstrap(): Promise<void> {
    await Promise.all([this.shopee, this.lazada].map((queue) => queue.setGlobalConcurrency(1)));
  }
}
