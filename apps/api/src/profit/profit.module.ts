import { InjectQueue } from '@nestjs/bullmq';
import { Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { SETTLEMENTS_QUEUE } from '../queue/outbox.js';
import { QueueModule } from '../queue/queue.module.js';
import { AdminOrdersController } from './admin-orders.controller.js';
import { AdminProfitController } from './admin-profit.controller.js';
import { AdminReportController } from './admin-report.controller.js';
import { SettlementsProcessor, SettlementSync, SYNC_JOB } from './settlement-sync.js';

const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1_000;

/** Profit per order and its report, and the settlement sync that turns its estimates into the channels' figures. */
@Module({
  imports: [QueueModule],
  // AdminOrdersController after AdminProfitController: its /:id must not catch /profit.
  controllers: [AdminProfitController, AdminOrdersController, AdminReportController],
  providers: [SettlementSync, SettlementsProcessor],
})
export class ProfitModule implements OnApplicationBootstrap {
  constructor(@InjectQueue(SETTLEMENTS_QUEUE) private readonly settlements: Queue) {}

  /** One schedule in Redis, however many instances run. */
  async onApplicationBootstrap(): Promise<void> {
    await this.settlements.upsertJobScheduler(
      SYNC_JOB,
      { every: SYNC_INTERVAL_MS },
      { name: SYNC_JOB, opts: { removeOnComplete: true, removeOnFail: 100 } },
    );
  }
}
