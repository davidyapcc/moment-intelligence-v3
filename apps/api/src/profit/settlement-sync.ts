import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { BadGatewayException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  CHANNEL_REGISTRY,
  SETTLEMENT_SOURCE,
  type ChannelRegistry,
  type MarketplaceChannel,
} from '../channels/channel-adapters.js';
import type { Order, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SETTLEMENTS_QUEUE } from '../queue/outbox.js';
import { lockOrder } from '../refunds/refund-records.js';

export const SYNC_JOB = 'sync-settlements';
/** Lazada's finance API looks back less than 180 days. */
const SYNC_WINDOW_MS = 90 * 24 * 60 * 60 * 1_000;

export type SyncResult = 'UPDATED' | 'NOTHING_YET' | 'ALREADY_FINAL' | 'NOT_COMPLETED';

/** Replaces a marketplace order's estimated income with the channel's own figures (ADR 0016). */
@Injectable()
export class SettlementSync {
  private readonly logger = new Logger(SettlementSync.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CHANNEL_REGISTRY) private readonly registry: ChannelRegistry,
  ) {}

  /** One order, on an admin's request. */
  async sync(orderId: number): Promise<SyncResult> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException(`No order ${orderId}`);
    if (order.channel === 'WEBSITE') throw new ConflictException('A website order has no channel settlement to fetch');
    return this.syncOrder(order);
  }

  /** The repeating job: recent marketplace orders that still have an estimate. */
  async syncDue(now = new Date()): Promise<void> {
    const orders = await this.prisma.order.findMany({
      where: {
        placedAt: { gte: new Date(now.getTime() - SYNC_WINDOW_MS) },
        OR: [{ channel: 'LAZADA' }, { channel: 'SHOPEE', channelStatus: 'COMPLETED' }],
        settlementEntries: { some: { isFinal: false } },
      },
      orderBy: { id: 'asc' },
    });
    // shortcut: one order at a time, all in one job; page and spread them once the platforms' rate limits bite.
    for (const order of orders) {
      try {
        await this.syncOrder(order);
      } catch (error) {
        this.logger.error(`Settlement of ${order.channel} order ${order.externalOrderId} not synced: ${messageOf(error)}`);
      }
    }
  }

  private async syncOrder({ id, channel, externalOrderId, channelStatus }: Order): Promise<SyncResult> {
    const marketplace = channel as MarketplaceChannel;
    // Shopee has no escrow before an order completes.
    if (marketplace === 'SHOPEE' && channelStatus !== 'COMPLETED') return 'NOT_COMPLETED';
    const where = { orderId: id, source: SETTLEMENT_SOURCE[marketplace] };
    if (await isSettled(this.prisma, where)) return 'ALREADY_FINAL';

    const entries = await this.registry[marketplace]!.settlements.fetchSettlement(externalOrderId).catch((error: unknown) => {
      throw new BadGatewayException(`Could not fetch the ${channel} settlement: ${messageOf(error)}`);
    });
    if (entries.length === 0) return 'NOTHING_YET';
    return this.prisma.$transaction(async (tx) => {
      // Two syncs at once would otherwise both insert, and count the money twice.
      await lockOrder(tx, id);
      // Again under the lock: a slower sync must not put estimates back over final figures.
      if (await isSettled(tx, where)) return 'ALREADY_FINAL';
      await tx.settlementEntry.deleteMany({ where });
      await tx.settlementEntry.createMany({
        data: entries.map(({ amountMyr, ...entry }) => ({ ...entry, ...where, amount: amountMyr, currency: 'MYR' as const })),
      });
      return 'UPDATED';
    });
  }
}

/** The channel's figures are in and every one is final. */
async function isSettled(db: Prisma.TransactionClient, where: Prisma.SettlementEntryWhereInput): Promise<boolean> {
  const stored = await db.settlementEntry.findMany({ where, select: { isFinal: true } });
  return stored.length > 0 && stored.every((entry) => entry.isFinal);
}

@Processor(SETTLEMENTS_QUEUE)
export class SettlementsProcessor extends WorkerHost {
  private readonly logger = new Logger(SettlementsProcessor.name);

  constructor(private readonly settlements: SettlementSync) {
    super();
  }

  async process(): Promise<void> {
    await this.settlements.syncDue();
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(`Job ${job?.name} ${job?.id} failed: ${error.message}`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
