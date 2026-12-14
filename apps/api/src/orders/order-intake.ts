import { Injectable, Logger } from '@nestjs/common';
import { INCOME_ESTIMATE_LABEL, SETTLEMENT_SOURCE } from '../channels/channel-adapters.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Channel } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { writeOutbox } from '../queue/outbox.js';
import { recordCancellation } from '../refunds/refund-records.js';

/** One sighting of an order, already mapped to our variations. */
export interface IncomingOrder {
  channel: Channel;
  externalOrderId: string;
  /** The channel's raw status; the website has none. */
  channelStatus: string | null;
  /** Paid: eSIMs may be bought. */
  isReady: boolean;
  /** A Shopee order cancelled after it has eSIMs is a refund (ADR 0015). */
  isCancelled?: boolean;
  placedAt: Date;
  buyer?: { name: string; email: string };
  /** Ignored once the order has eSIMs. */
  lines: { variationId: number; quantity: number; unitPriceMyr: string; externalLineIds?: string[] }[];
}

/** The one place orders are written, whether they came by request, push or poll (ADR 0012). */
@Injectable()
export class OrderIntake {
  private readonly logger = new Logger(OrderIntake.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Stores the order once per (channel, external order id). The first sighting that is ready
   * creates one eSIM per unit, each with its outbox message, in the same transaction. Until then
   * the items follow the latest sighting, so units dropped before payment are never bought. A Shopee
   * order cancelled once it has eSIMs is refunded here, as its cancellation carries no return.
   */
  async record(order: IncomingOrder): Promise<{ isNew: boolean }> {
    const { channel, externalOrderId, channelStatus } = order;
    return this.prisma.$transaction(async (tx) => {
      const { fxRateUsdMyr } = await tx.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
      const { count } = await tx.order.createMany({
        data: [
          {
            channel,
            externalOrderId,
            channelStatus,
            fxRateUsdMyr,
            placedAt: order.placedAt,
            buyerName: order.buyer?.name,
            buyerEmail: order.buyer?.email,
          },
        ],
        skipDuplicates: true,
      });
      // Holds the row until commit, so two sightings at once cannot both create its eSIMs.
      const [{ id, previousStatus }] = await tx.$queryRaw<[{ id: number; previousStatus: string | null }]>`
        SELECT id, "channelStatus" AS "previousStatus" FROM "Order" WHERE channel = ${channel}::"Channel" AND "externalOrderId" = ${externalOrderId} FOR NO KEY UPDATE`;
      if (count === 0) await tx.order.update({ where: { id }, data: { channelStatus } });

      const hasEsims = (await tx.esim.count({ where: { orderItem: { orderId: id } } })) > 0;
      // The money will not come, so figures that are not final go, once: on the sighting that first says cancelled,
      // so what a later sync records stays.
      if (hasEsims && order.isCancelled && channelStatus !== previousStatus && channel !== 'WEBSITE') {
        await tx.settlementEntry.deleteMany({ where: { orderId: id, source: SETTLEMENT_SOURCE[channel], isFinal: false } });
      }
      // Shopee only: Lazada's cancellations also arrive as returns, and would be refunded twice.
      if (hasEsims && order.isCancelled && channel === 'SHOPEE') {
        const refunded = await recordCancellation(tx, id, externalOrderId);
        if (refunded > 0) this.logger.warn(`Shopee order ${externalOrderId} was cancelled: refunded its ${refunded} eSIMs`);
      }
      if (!hasEsims && order.lines.length > 0) {
        await tx.orderItem.deleteMany({ where: { orderId: id } });
        await tx.orderItem.createMany({ data: order.lines.map((line) => ({ ...line, orderId: id })) });
        if (order.isReady) {
          await createEsims(tx, id);
          await recordIncome(tx, id, order);
        }
      }
      return { isNew: count === 1 };
    });
  }
}

async function createEsims(tx: Prisma.TransactionClient, orderId: number): Promise<void> {
  const items = await tx.orderItem.findMany({
    where: { orderId },
    orderBy: { id: 'asc' },
    include: { variation: { include: { providerProduct: true } } },
  });
  const esims = await tx.esim.createManyAndReturn({
    data: items.flatMap((item) =>
      Array.from({ length: item.quantity }, () => ({ orderItemId: item.id, costUsd: item.variation.providerProduct.netPriceUsd })),
    ),
    select: { id: true },
  });
  await writeOutbox(tx, 'buy-esim', esims.map(({ id }) => ({ esimId: id })));
}

/**
 * The order total, written once, with the eSIMs, so an unpaid order counts nothing. Final on the website;
 * on a marketplace an estimate the settlement sync replaces (ADR 0016).
 */
async function recordIncome(tx: Prisma.TransactionClient, orderId: number, { channel, lines }: IncomingOrder): Promise<void> {
  const total = lines.reduce((sum, line) => sum.plus(new Prisma.Decimal(line.unitPriceMyr).times(line.quantity)), new Prisma.Decimal(0));
  const figure =
    channel === 'WEBSITE'
      ? { source: 'WEBSITE_PAYMENT' as const, label: 'Website payment', isFinal: true }
      : { source: SETTLEMENT_SOURCE[channel], label: INCOME_ESTIMATE_LABEL, isFinal: false };
  await tx.settlementEntry.create({ data: { orderId, kind: 'CHANNEL_INCOME', amount: total, currency: 'MYR', ...figure } });
}
