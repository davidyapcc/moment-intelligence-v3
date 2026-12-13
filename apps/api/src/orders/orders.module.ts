import { InjectQueue } from '@nestjs/bullmq';
import { Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { ORDERS_QUEUE } from '../queue/outbox.js';
import { QueueModule } from '../queue/queue.module.js';
import { AdminEsimsController } from './admin-esims.controller.js';
import { EsimPurchases } from './esim-purchases.js';
import { MarketplaceOrders } from './marketplace-orders.js';
import { MarketplacePushController } from './marketplace-push.controller.js';
import { OrderIntake } from './order-intake.js';
import { OrdersProcessor, POLL_JOB, PurchasesProcessor } from './order-processors.js';
import { TemporaryUnitPricer, UNIT_PRICER } from './unit-pricer.js';
import { WebsiteOrdersController } from './website-orders.controller.js';

const POLL_INTERVAL_MS = 10 * 60 * 1_000;

/** Order intake from all three channels and the eSIM purchases that follow. */
@Module({
  imports: [QueueModule],
  controllers: [WebsiteOrdersController, MarketplacePushController, AdminEsimsController],
  providers: [
    OrderIntake,
    MarketplaceOrders,
    EsimPurchases,
    OrdersProcessor,
    PurchasesProcessor,
    { provide: UNIT_PRICER, useClass: TemporaryUnitPricer },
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
