import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  DELIVERIES_QUEUE,
  LISTING_QUEUES,
  ORDERS_QUEUE,
  OUTBOX_ROUTES,
  PURCHASES_QUEUE,
  SETTLEMENTS_QUEUE,
  type OutboxType,
} from './outbox.js';

const RELAY_INTERVAL_MS = 1_000;
const BATCH_SIZE = 100;
const RELAY_TIMEOUT_MS = 30_000;

interface ClaimedMessage {
  id: number;
  type: OutboxType;
  payload: unknown;
}

/**
 * Moves outbox rows onto BullMQ queues (ADR 0003). Business code never enqueues directly:
 * it writes an outbox row in the same transaction as the change that causes the work.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly queues: Record<string, Queue>;
  private timer?: NodeJS.Timeout;
  private isRelaying = false;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(ORDERS_QUEUE) orders: Queue,
    @InjectQueue(PURCHASES_QUEUE) purchases: Queue,
    @InjectQueue(DELIVERIES_QUEUE) deliveries: Queue,
    @InjectQueue(SETTLEMENTS_QUEUE) settlements: Queue,
    @InjectQueue(LISTING_QUEUES.SHOPEE) shopee: Queue,
    @InjectQueue(LISTING_QUEUES.LAZADA) lazada: Queue,
  ) {
    this.queues = {
      [ORDERS_QUEUE]: orders,
      [PURCHASES_QUEUE]: purchases,
      [DELIVERIES_QUEUE]: deliveries,
      [SETTLEMENTS_QUEUE]: settlements,
      [LISTING_QUEUES.SHOPEE]: shopee,
      [LISTING_QUEUES.LAZADA]: lazada,
    };
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), RELAY_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  /**
   * Relays one batch and returns how many rows it moved. The rows stay locked until they are
   * marked SENT, so another instance skips them; a crash in between adds them again under the
   * same job id, and every handler is safe to run twice.
   */
  async relayBatch(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      // Prisma fills availableAt from this process's clock, so compare with it, not the database's now().
      const rows = await tx.$queryRaw<ClaimedMessage[]>`
        SELECT id, type, payload FROM "OutboxMessage"
        WHERE status = 'PENDING' AND "availableAt" <= ${new Date()} AND type = ANY(${Object.keys(OUTBOX_ROUTES)})
        ORDER BY id LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED`;
      const listingQueues = await queuesByListing(tx, rows);
      for (const { id, type, payload } of rows) {
        const { queue, job } = OUTBOX_ROUTES[type];
        const name = queue ?? listingQueues.get((payload as { listingId: number }).listingId);
        // No queue: the listing is gone or its channel has no publisher, so there is nothing to do.
        if (name) await this.queues[name]!.add(type, payload, { ...job, jobId: `outbox-${id}`, removeOnComplete: true });
      }
      await tx.outboxMessage.updateMany({ where: { id: { in: rows.map((row) => row.id) } }, data: { status: 'SENT' } });
      return rows.length;
      // Longer than the 5 s default: a batch that timed out would be claimed again each time, starving later rows.
    }, { timeout: RELAY_TIMEOUT_MS });
  }

  private async tick(): Promise<void> {
    // A slow Redis must not stack up overlapping batches.
    if (this.isRelaying) return;
    this.isRelaying = true;
    try {
      await this.relayBatch();
    } catch (error) {
      this.logger.error('Outbox relay batch failed', error instanceof Error ? error.stack : error);
    } finally {
      this.isRelaying = false;
    }
  }
}

/** The channel queue of each listing named by a message that has no queue of its own. */
async function queuesByListing(tx: Prisma.TransactionClient, rows: ClaimedMessage[]): Promise<Map<number, string | undefined>> {
  const ids = rows.filter((row) => !OUTBOX_ROUTES[row.type].queue).map((row) => (row.payload as { listingId: number }).listingId);
  const listings = await tx.listing.findMany({ where: { id: { in: ids } }, select: { id: true, channel: true } });
  return new Map(listings.map(({ id, channel }) => [id, channel === 'WEBSITE' ? undefined : LISTING_QUEUES[channel]]));
}
