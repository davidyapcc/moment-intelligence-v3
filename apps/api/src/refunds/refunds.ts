import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import type { RefundStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { esimUsage } from './esim-usage.js';
import { lockOrder, markRefunded, sum } from './refund-records.js';

export const NO_SUCH_ORDER = 'No such order for this email';
// shortcut: the newest only, no paging; page this once the back-office needs older ones.
const LIST_LIMIT = 500;

/** A refunded eSIM still waiting for the provider to say what it credits. `providerPurchases`: those with an ICCID. */
export function isAwaitingCredit(item: {
  status: RefundStatus;
  providerCreditUsd: Prisma.Decimal | null;
  esim: { iccid: string | null; providerPurchases: unknown[] };
}): boolean {
  const { status, providerCreditUsd, esim } = item;
  return status === 'APPROVED' && providerCreditUsd === null && wasBought(esim);
}

/** Actually bought from the provider. `providerPurchases`: those with an ICCID. */
export function wasBought(esim: { iccid: string | null; providerPurchases: unknown[] }): boolean {
  return esim.iccid !== null || esim.providerPurchases.length > 0;
}

/** Actually bought: only such an eSIM has a cost the provider can credit (ADR 0015). */
const BOUGHT: Prisma.EsimWhereInput = { OR: [{ iccid: { not: null } }, { providerPurchases: { some: { iccid: { not: null } } } }] };

const REFUND_VIEW = {
  order: { select: { externalOrderId: true } },
  items: {
    orderBy: { esimId: 'asc' },
    include: {
      esim: {
        include: {
          providerPurchases: { where: { iccid: { not: null } }, select: { id: true } },
          orderItem: { select: { variation: { select: { providerProduct: { select: { productCode: true } } } } } },
        },
      },
    },
  },
} satisfies Prisma.RefundInclude;

/** Website refunds and what an admin does with any refund (ADR 0015). */
@Injectable()
export class Refunds {
  constructor(private readonly prisma: PrismaService) {}

  /** A buyer's request for eSIMs of their order, which the caller has authenticated. */
  async request(orderId: number, esimIds: number[]): Promise<{ refundId: number; status: RefundStatus }> {
    return this.prisma.$transaction(async (tx) => {
      await lockOrder(tx, orderId);
      const esims = await tx.esim.findMany({
        where: { id: { in: esimIds }, orderItem: { orderId } },
        include: { orderItem: { select: { unitPriceMyr: true } }, refundItems: { where: { status: { not: 'REJECTED' } } } },
      });
      // An eSIM of another order answers like a wrong email, so nothing leaks.
      if (esims.length !== esimIds.length) throw new NotFoundException(NO_SUCH_ORDER);
      if (esims.some((esim) => esim.status === 'REFUNDED' || esim.refundItems.length > 0)) {
        throw new ConflictException('An eSIM is already refunded or has a refund waiting');
      }
      const { id, status } = await tx.refund.create({
        data: {
          channel: 'WEBSITE',
          orderId,
          buyerRefundMyr: sum(esims.map((esim) => esim.orderItem.unitPriceMyr)),
          items: { create: esimIds.map((esimId) => ({ esimId })) },
        },
      });
      return { refundId: id, status };
    });
  }

  /** Freezes the eSIMs and pays the buyer back: their unit prices, or less for a used eSIM. */
  async approve(refundId: number, buyerRefundMyr?: string) {
    await this.decide(refundId, async (tx, { orderId, items }) => {
      const paid = sum(items.map((item) => item.esim.orderItem.unitPriceMyr));
      const amount = buyerRefundMyr === undefined ? paid : new Prisma.Decimal(buyerRefundMyr);
      if (amount.greaterThan(paid)) {
        throw new UnprocessableEntityException(`The buyer paid ${paid.toFixed(2)} MYR for these eSIMs`);
      }
      await tx.refund.update({ where: { id: refundId }, data: { status: 'APPROVED', buyerRefundMyr: amount } });
      const esimIds = items.map((item) => item.esimId);
      await markRefunded(tx, esimIds);
      await tx.settlementEntry.create({
        data: {
          orderId,
          kind: 'BUYER_REFUND',
          amount: amount.negated(),
          currency: 'MYR',
          source: 'WEBSITE_PAYMENT',
          label: 'Buyer refund',
          isFinal: true,
        },
      });
    });
    return this.view(refundId);
  }

  /** Leaves the eSIMs as they were; they can be refunded again. */
  async reject(refundId: number) {
    await this.decide(refundId, async (tx) => {
      await tx.refund.update({ where: { id: refundId }, data: { status: 'REJECTED' } });
    });
    return this.view(refundId);
  }

  /** What the provider credited for one eSIM; recording it again corrects it. */
  async recordCredit(itemId: number, creditUsd: string) {
    const credit = new Prisma.Decimal(creditUsd);
    const refundId = await this.prisma.$transaction(async (tx) => {
      const item = await tx.refundItem.findUnique({
        where: { id: itemId },
        include: { refund: { select: { orderId: true } }, esim: { select: { costUsd: true } } },
      });
      if (!item) throw new NotFoundException(`No refund item ${itemId}`);
      if (item.status !== 'APPROVED') throw new ConflictException(`The refund is ${item.status}; a credit needs an approved one`);
      const { esimId, refund } = item;
      if ((await tx.esim.count({ where: { id: esimId, ...BOUGHT } })) === 0) {
        throw new ConflictException(`eSIM ${esimId} was never bought, so there is nothing to credit`);
      }
      if (credit.greaterThan(item.esim.costUsd)) {
        throw new UnprocessableEntityException(`The eSIM cost ${item.esim.costUsd.toFixed(2)} USD`);
      }
      // First, as it locks the item: two recordings at once then make one entry, not two.
      await tx.refundItem.update({ where: { id: itemId }, data: { providerCreditUsd: credit } });
      const entry = await tx.settlementEntry.findFirst({ where: { esimId, kind: 'PROVIDER_CREDIT' } });
      if (entry) await tx.settlementEntry.update({ where: { id: entry.id }, data: { amount: credit } });
      else {
        await tx.settlementEntry.create({
          data: {
            orderId: refund.orderId,
            esimId,
            kind: 'PROVIDER_CREDIT',
            amount: credit,
            currency: 'USD',
            source: 'ADMIN',
            label: 'Provider credit',
            isFinal: true,
          },
        });
      }
      return item.refundId;
    });
    return this.view(refundId);
  }

  async list({ status, awaitingCredit }: { status?: RefundStatus; awaitingCredit?: boolean }) {
    const refunds = await this.prisma.refund.findMany({
      where: {
        status,
        ...(awaitingCredit && { items: { some: { status: 'APPROVED', providerCreditUsd: null, esim: BOUGHT } } }),
      },
      orderBy: { id: 'desc' },
      take: LIST_LIMIT,
      include: REFUND_VIEW,
    });
    return refunds.map(toView);
  }

  async view(refundId: number) {
    return toView(await this.prisma.refund.findUniqueOrThrow({ where: { id: refundId }, include: REFUND_VIEW }));
  }

  /** One decision per website request; marketplace refunds follow the platform instead. */
  private async decide(
    refundId: number,
    change: (tx: Prisma.TransactionClient, refund: DecidableRefund) => Promise<void>,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const found = await tx.refund.findUnique({ where: { id: refundId }, select: { orderId: true } });
      if (!found) throw new NotFoundException(`No refund ${refundId}`);
      await lockOrder(tx, found.orderId);
      const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: DECIDABLE });
      if (refund.channel !== 'WEBSITE') throw new ConflictException(`${refund.channel} decides its own returns`);
      if (refund.status !== 'REQUESTED') throw new ConflictException(`Refund ${refundId} is already ${refund.status}`);
      await change(tx, refund);
    });
  }
}

const DECIDABLE = {
  items: { include: { esim: { select: { orderItem: { select: { unitPriceMyr: true } } } } } },
} satisfies Prisma.RefundInclude;

type DecidableRefund = Prisma.RefundGetPayload<{ include: typeof DECIDABLE }>;

function toView({ order, items, ...refund }: Prisma.RefundGetPayload<{ include: typeof REFUND_VIEW }>) {
  const { id, channel, externalRefundId, status, buyerRefundMyr, createdAt, updatedAt } = refund;
  return {
    id,
    channel,
    externalRefundId,
    orderNo: order.externalOrderId,
    status,
    buyerRefundMyr: buyerRefundMyr.toFixed(2),
    createdAt,
    updatedAt,
    items: items.map(({ id: itemId, esimId, providerCreditUsd, esim }) => ({
      id: itemId,
      esimId,
      productCode: esim.orderItem.variation.providerProduct.productCode,
      esimStatus: esim.status,
      usage: esimUsage(esim),
      costUsd: esim.costUsd.toFixed(2),
      providerCreditUsd: providerCreditUsd?.toFixed(2) ?? null,
      awaitingCredit: isAwaitingCredit({ status, providerCreditUsd, esim }),
      flaggedReason: esim.flaggedReason,
    })),
  };
}
