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
import { SETTLEMENTS_QUEUE, type OutboxPayloads } from '../queue/outbox.js';
import { lockOrder } from '../refunds/refund-records.js';

export const SYNC_JOB = 'sync-settlements';
/** Lazada's finance API looks back less than 180 days. */
const SYNC_WINDOW_MS = 90 * 24 * 60 * 60 * 1_000;
/** The Lazada adapter reads 179 days of transactions, so an older order's figures would come back cut short. */
const LAZADA_LOOKBACK_MS = 179 * 24 * 60 * 60 * 1_000;

export type SyncResult = 'UPDATED' | 'NOTHING_YET' | 'ALREADY_FINAL' | 'NOT_COMPLETED' | 'TOO_OLD';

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

  /** Once more after a marketplace refund, which may change figures that were already final. */
  async syncAfterRefund({ orderId }: OutboxPayloads['resync-settlement']): Promise<void> {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    if ((await this.syncOrder(order, { isAfterRefund: true })) === 'TOO_OLD') {
      this.logger.warn(`Lazada order ${order.externalOrderId} is too old to refetch after its refund; its figures are unchanged`);
    }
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

  private async syncOrder(
    { id, channel, externalOrderId, channelStatus, placedAt }: Order,
    { isAfterRefund = false } = {},
  ): Promise<SyncResult> {
    const marketplace = channel as MarketplaceChannel;
    const where = { orderId: id, source: SETTLEMENT_SOURCE[marketplace] };
    const wasSettled = await isSettled(this.prisma, where);
    // Only a refund reopens final figures.
    if (wasSettled && !isAfterRefund) return 'ALREADY_FINAL';
    // Shopee has no escrow before an order completes; one with final figures did.
    if (!wasSettled && marketplace === 'SHOPEE' && channelStatus !== 'COMPLETED') return 'NOT_COMPLETED';
    // Part of the transactions would replace the whole.
    if (marketplace === 'LAZADA' && placedAt.getTime() < Date.now() - LAZADA_LOOKBACK_MS) return 'TOO_OLD';

    const fetchStartedAt = new Date();
    const entries = await this.registry[marketplace]!.settlements.fetchSettlement(externalOrderId).catch((error: unknown) => {
      throw new BadGatewayException(`Could not fetch the ${channel} settlement: ${messageOf(error)}`);
    });
    if (entries.length === 0) return 'NOTHING_YET';
    return this.prisma.$transaction(async (tx) => {
      // Two syncs at once would otherwise both insert, and count the money twice.
      await lockOrder(tx, id);
      // Again under the lock: a slower sync must not put estimates back over final figures,
      // or undo what was stored while it was fetching, such as a post-refund sync.
      // shortcut: compares this instance's clock with another's createdAt; use one clock if instances drift apart.
      if (!isAfterRefund) {
        if (await isSettled(tx, where)) return 'ALREADY_FINAL';
        if ((await tx.settlementEntry.count({ where: { ...where, createdAt: { gt: fetchStartedAt } } })) > 0) return 'UPDATED';
      }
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

  async process(job: Job): Promise<void> {
    if (job.name === SYNC_JOB) await this.settlements.syncDue();
    else await this.settlements.syncAfterRefund(job.data as OutboxPayloads['resync-settlement']);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(`Job ${job?.name} ${job?.id} failed: ${error.message}`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
