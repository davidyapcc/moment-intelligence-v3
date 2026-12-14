import { InjectQueue } from '@nestjs/bullmq';
import { Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { ORDERS_QUEUE } from '../queue/outbox.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { PricingService } from '../pricing/pricing.service.js';
import { QueueModule } from '../queue/queue.module.js';
import { RefundsModule } from '../refunds/refunds.module.js';
import { AdminEsimsController } from './admin-esims.controller.js';
import { EsimDelivery } from './esim-delivery.js';
import { EsimPurchases } from './esim-purchases.js';
import { MarketplaceOrders } from './marketplace-orders.js';
import { MarketplacePushController } from './marketplace-push.controller.js';
import { OrderIntake } from './order-intake.js';
import { DeliveriesProcessor, OrdersProcessor, POLL_JOB, PurchasesProcessor } from './order-processors.js';
import { ProviderEvents } from './provider-events.js';
import { ProviderWebhookController } from './provider-webhook.controller.js';
import { UNIT_PRICER } from './unit-pricer.js';
import { WebsiteOrdersController } from './website-orders.controller.js';

const POLL_INTERVAL_MS = 10 * 60 * 1_000;

/** Order intake from all three channels, the eSIM purchases that follow, and their delivery. */
@Module({
  imports: [QueueModule, PricingModule, RefundsModule],
  controllers: [WebsiteOrdersController, MarketplacePushController, ProviderWebhookController, AdminEsimsController],
  providers: [
    OrderIntake,
    MarketplaceOrders,
    EsimPurchases,
    OrdersProcessor,
    PurchasesProcessor,
    ProviderEvents,
    EsimDelivery,
    DeliveriesProcessor,
    { provide: UNIT_PRICER, useExisting: PricingService },
  ],
})
export class OrdersModule implements OnApplicationBootstrap {
  constructor(@InjectQueue(ORDERS_QUEUE) private readonly orders: Queue) {}

  /** One schedule in Redis, however many instances run. */
  async onApplicationBootstrap(): Promise<void> {
    await this.orders.upsertJobScheduler(
      POLL_JOB,
      { every: POLL_INTERVAL_MS },
      { name: POLL_JOB, opts: { removeOnComplete: true, removeOnFail: 100 } },
    );
  }
}
