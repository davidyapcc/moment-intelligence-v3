import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CHANNEL_REGISTRY,
  MARKETPLACE_CHANNELS,
  type ChannelOrderLine,
  type ChannelRegistry,
  type MarketplaceChannel,
  type OrderFeed,
} from '../channels/channel-adapters.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { OutboxPayloads } from '../queue/outbox.js';
import { OrderIntake, type IncomingOrder } from './order-intake.js';

/** The poll looks further back than its interval, so a late or failed run leaves no gap (ADR 0012). */
const POLL_WINDOW_MS = 60 * 60 * 1_000;

/** An order line that matches no variation: the order is not stored until an admin fixes the cause. */
export class UnknownSkuError extends Error {
  constructor(channel: MarketplaceChannel, sellerSku: string) {
    super(`No ${channel} variation for seller SKU "${sellerSku}"`);
    this.name = 'UnknownSkuError';
  }
}

/** The one handler for Shopee and Lazada orders, fed by pushes and by the poll (ADR 0012). */
@Injectable()
export class MarketplaceOrders {
  private readonly logger = new Logger(MarketplaceOrders.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly intake: OrderIntake,
    @Inject(CHANNEL_REGISTRY) private readonly registry: ChannelRegistry,
  ) {}

  /** Fetches one order from its channel and stores what it now says. */
  async sync(channel: MarketplaceChannel, externalOrderId: string): Promise<void> {
    const order = await this.feed(channel).fetchOrder(externalOrderId);
    // Once an order has eSIMs its lines are fixed, so a later SKU change cannot block its status.
    const hasEsims = (await this.prisma.esim.count({ where: { orderItem: { order: { channel, externalOrderId } } } })) > 0;
    await this.intake.record({
      channel,
      externalOrderId,
      channelStatus: order.rawStatus,
      isReady: order.state === 'READY',
      isCancelled: order.state === 'CANCELLED',
      placedAt: order.placedAt,
      lines: hasEsims ? [] : await this.toOurLines(channel, order.lines),
    });
  }

  /** The job behind a push. */
  async handlePush({ channel, externalOrderId, inboundEventId }: OutboxPayloads['fetch-order']): Promise<void> {
    await this.syncPushed(channel, externalOrderId, [inboundEventId]);
  }

  /** Syncs a pushed order and notes the outcome on the InboundEvents that named it. */
  private async syncPushed(channel: MarketplaceChannel, externalOrderId: string, inboundEventIds: number[]): Promise<void> {
    const where = { id: { in: inboundEventIds } };
    try {
      await this.sync(channel, externalOrderId);
      await this.prisma.inboundEvent.updateMany({ where, data: { processedAt: new Date(), error: null } });
    } catch (error) {
      await this.prisma.inboundEvent.updateMany({ where, data: { error: messageOf(error) } });
      // Retrying cannot map an unknown SKU; the next push or poll picks the order up once it is fixed.
      if (!(error instanceof UnknownSkuError)) throw error;
      this.logger.error(`${channel} order ${externalOrderId} not stored: ${error.message}`);
    }
  }

  /** The backstop for lost pushes. One order or channel that fails does not hold back the rest. */
  async poll(now = new Date()): Promise<void> {
    const since = new Date(now.getTime() - POLL_WINDOW_MS);
    for (const channel of MARKETPLACE_CHANNELS) {
      let orderIds: string[];
      try {
        orderIds = await this.feed(channel).listUpdatedOrders(since, now);
      } catch (error) {
        this.logger.error(`Could not list updated ${channel} orders: ${messageOf(error)}`);
        continue;
      }
      for (const orderId of orderIds) {
        try {
          await this.sync(channel, orderId);
        } catch (error) {
          this.logger.error(`Poll of ${channel} order ${orderId} failed: ${messageOf(error)}`);
        }
      }
    }
    await this.retryFailedPushes();
  }

  /**
   * A pushed order that never synced is tried on every poll, however old: by the time an admin fixes
   * an unknown SKU, or an outage ends, the window may have passed it by.
   * shortcut: retries all of them, one at a time; bound this if unfixable orders ever pile up.
   */
  private async retryFailedPushes(): Promise<void> {
    const events = await this.prisma.inboundEvent.findMany({
      where: { source: { in: [...MARKETPLACE_CHANNELS] }, processedAt: null, error: { not: null } },
      orderBy: { id: 'asc' },
    });
    const pushedOrders = events.flatMap(({ id, source, payload }) => {
      const channel = source as MarketplaceChannel;
      try {
        const { kind, externalId } = this.feed(channel).parsePush(Buffer.from(JSON.stringify(payload)));
        return kind === 'ORDER' ? [{ id, channel, externalOrderId: externalId }] : [];
      } catch (error) {
        this.logger.error(`Could not re-read ${channel} push ${id}: ${messageOf(error)}`);
        return [];
      }
    });
    // One order can have several failed pushes (Lazada sends one per line): fetch it once for all of them.
    const byOrder = new Map<string, typeof pushedOrders>();
    for (const push of pushedOrders) {
      const key = `${push.channel}:${push.externalOrderId}`;
      byOrder.set(key, [...(byOrder.get(key) ?? []), push]);
    }
    for (const pushes of byOrder.values()) {
      const { channel, externalOrderId } = pushes[0]!;
      try {
        await this.syncPushed(channel, externalOrderId, pushes.map((push) => push.id));
      } catch (error) {
        this.logger.error(`Retry of ${channel} order ${externalOrderId} failed: ${messageOf(error)}`);
      }
    }
  }

  private feed(channel: MarketplaceChannel): OrderFeed {
    return this.registry[channel]!.orders;
  }

  /** Seller SKU = provider productCode (ADR 0010), with the platform's SKU id as the fallback. */
  private async toOurLines(channel: MarketplaceChannel, lines: ChannelOrderLine[]): Promise<IncomingOrder['lines']> {
    const skuIds = lines.flatMap((line) => line.externalSkuId ?? []);
    const variations = await this.prisma.variation.findMany({
      where: {
        channel,
        OR: [{ providerProduct: { productCode: { in: lines.map((line) => line.sellerSku) } } }, { externalSkuId: { in: skuIds } }],
      },
      select: { id: true, externalSkuId: true, providerProduct: { select: { productCode: true } } },
    });
    return lines.map((line) => {
      const variation =
        variations.find((v) => v.providerProduct.productCode === line.sellerSku) ??
        variations.find((v) => v.externalSkuId !== null && v.externalSkuId === line.externalSkuId);
      if (!variation) throw new UnknownSkuError(channel, line.sellerSku);
      const { quantity, unitPriceMyr, externalLineIds } = line;
      return { variationId: variation.id, quantity, unitPriceMyr, externalLineIds };
    });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
