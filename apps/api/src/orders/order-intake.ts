import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { Channel } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { writeOutbox } from '../queue/outbox.js';

/** One sighting of an order, already mapped to our variations. */
export interface IncomingOrder {
  channel: Channel;
  externalOrderId: string;
  /** The channel's raw status; the website has none. */
  channelStatus: string | null;
  /** Paid: eSIMs may be bought. */
  isReady: boolean;
  placedAt: Date;
  buyer?: { name: string; email: string };
  /** Ignored once the order has eSIMs. */
  lines: { variationId: number; quantity: number; unitPriceMyr: string; externalLineIds?: string[] }[];
}

/** The one place orders are written, whether they came by request, push or poll (ADR 0012). */
@Injectable()
export class OrderIntake {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Stores the order once per (channel, external order id). The first sighting that is ready
   * creates one eSIM per unit, each with its outbox message, in the same transaction. Until then
   * the items follow the latest sighting, so units dropped before payment are never bought.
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
      const [{ id }] = await tx.$queryRaw<[{ id: number }]>`
        SELECT id FROM "Order" WHERE channel = ${channel}::"Channel" AND "externalOrderId" = ${externalOrderId} FOR UPDATE`;
      if (count === 0) await tx.order.update({ where: { id }, data: { channelStatus } });

      const hasEsims = (await tx.esim.count({ where: { orderItem: { orderId: id } } })) > 0;
      if (!hasEsims && order.lines.length > 0) {
        await tx.orderItem.deleteMany({ where: { orderId: id } });
        await tx.orderItem.createMany({ data: order.lines.map((line) => ({ ...line, orderId: id })) });
        if (order.isReady) await createEsims(tx, id);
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
