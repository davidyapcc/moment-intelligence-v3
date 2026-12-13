import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma, ProviderPurchase } from '../generated/prisma/client.js';
import type { Channel } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PROVIDER_CLIENT, ProviderError, type ProviderClient } from '../provider/provider-client.js';
import { writeOutbox } from '../queue/outbox.js';

const ORDER_PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };

/** An eSIM with its live purchase (at most one) and what a new purchase needs. */
const ESIM_TO_BUY = {
  providerPurchases: { where: { status: { not: 'FAILED' } } },
  orderItem: {
    select: {
      orderId: true,
      order: { select: { channel: true, externalOrderId: true } },
      variation: { select: { providerProduct: { select: { productCode: true } } } },
    },
  },
} satisfies Prisma.EsimInclude;

type EsimToBuy = Prisma.EsimGetPayload<{ include: typeof ESIM_TO_BUY }>;
type ClaimedPurchase = ProviderPurchase & { productCode: string };

/** Buys each eSIM from the provider through its ProviderPurchase rows (ADR 0002). */
@Injectable()
export class EsimPurchases {
  private readonly logger = new Logger(EsimPurchases.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PROVIDER_CLIENT) private readonly provider: ProviderClient,
  ) {}

  /**
   * Safe to run any number of times: the purchase and its idempotency key are committed before the
   * provider is called, and every retry reuses them. A retryable failure is thrown for the queue to
   * retry; a permanent one fails the purchase and the eSIM.
   */
  async buy(esimId: number): Promise<void> {
    const purchase = await this.claim(esimId);
    if (!purchase) return;
    const { id, productCode, channelOrderNo, idempotencyKey } = purchase;
    try {
      const orderNo = await this.provider.createOrder(productCode, channelOrderNo, idempotencyKey);
      // Only from CREATED: the provider's webhook may have moved it on before this answer arrived.
      await this.prisma.providerPurchase.updateMany({ where: { id, status: 'CREATED' }, data: { status: 'ACCEPTED', orderNo } });
    } catch (error) {
      if (!(error instanceof ProviderError) || error.retryable) throw error;
      await this.fail(purchase, error);
    }
  }

  /** An admin's second try after a failed purchase: a new purchase under a new key (ADR 0012). */
  async retry(esimId: number): Promise<{ esimId: number; status: 'PURCHASING' }> {
    return this.prisma.$transaction(async (tx) => {
      const esim = await lockEsim(tx, esimId);
      if (!esim) throw new NotFoundException(`No eSIM ${esimId}`);
      if (esim.status !== 'FAILED' || esim.providerPurchases.length > 0) {
        throw new ConflictException(`eSIM ${esimId} is ${esim.status}; only one whose purchase failed can be retried`);
      }
      await createPurchase(tx, esim);
      await tx.esim.update({ where: { id: esimId }, data: { status: 'PURCHASING' } });
      await writeOutbox(tx, 'buy-esim', [{ esimId }]);
      return { esimId, status: 'PURCHASING' as const };
    });
  }

  /** The purchase to send to the provider, saved first; null when there is nothing left to send. */
  private async claim(esimId: number): Promise<ClaimedPurchase | null> {
    return this.prisma.$transaction(async (tx) => {
      const esim = await lockEsim(tx, esimId);
      if (!esim) return null;
      const { productCode } = esim.orderItem.variation.providerProduct;
      const [live] = esim.providerPurchases;
      if (live) {
        return live.status === 'CREATED' && esim.status === 'PURCHASING' ? { ...live, productCode } : null;
      }
      // Only a PENDING eSIM gets a purchase here: after a failure, only an admin starts another.
      if (esim.status !== 'PENDING') return null;
      const purchase = await createPurchase(tx, esim);
      await tx.esim.update({ where: { id: esimId }, data: { status: 'PURCHASING' } });
      return { ...purchase, productCode };
    });
  }

  private async fail({ id, esimId }: ClaimedPurchase, error: ProviderError): Promise<void> {
    this.logger.error(`Purchase ${id} for eSIM ${esimId} failed: ${error.message}`);
    await this.prisma.$transaction(async (tx) => {
      // The eSIM first, as the webhook does, so the two cannot deadlock.
      await lockEsim(tx, esimId);
      const { count } = await tx.providerPurchase.updateMany({
        where: { id, status: 'CREATED' },
        data: { status: 'FAILED', errorCode: error.subCode ?? error.code, errorMessage: error.message },
      });
      if (count > 0) await settleFailedEsim(tx, esimId);
    });
  }
}

/**
 * For an eSIM whose live purchase just failed; call it with the eSIM row locked. An earlier purchase may
 * have been issued after all, its late success stored while the failed one was live: we own that eSIM,
 * so it is delivered rather than left for an admin to buy another (ADR 0013).
 */
export async function settleFailedEsim(tx: Prisma.TransactionClient, esimId: number): Promise<void> {
  const owned = await tx.providerPurchase.findFirst({ where: { esimId, iccid: { not: null } }, orderBy: { id: 'asc' } });
  const data = owned
    ? { status: 'ISSUED' as const, iccid: owned.iccid, lpaString: owned.lpaString }
    : { status: 'FAILED' as const };
  // Only from PURCHASING: a refunded eSIM stays refunded.
  const { count } = await tx.esim.updateMany({ where: { id: esimId, status: 'PURCHASING' }, data });
  if (!owned || count === 0) return;
  await tx.providerPurchase.update({ where: { id: owned.id }, data: { status: 'ISSUED', errorCode: null, errorMessage: null } });
  await writeOutbox(tx, 'deliver-esim', [{ esimId }]);
}

/** Locks the eSIM row until commit, so two workers cannot each start a purchase for it. */
export async function lockEsim(tx: Prisma.TransactionClient, esimId: number): Promise<EsimToBuy | null> {
  await tx.$queryRaw`SELECT id FROM "Esim" WHERE id = ${esimId} FOR UPDATE`;
  return tx.esim.findUnique({ where: { id: esimId }, include: ESIM_TO_BUY });
}

async function createPurchase(tx: Prisma.TransactionClient, esim: EsimToBuy): Promise<ProviderPurchase> {
  const { orderId, order } = esim.orderItem;
  // The eSIM's number among the order's units, so every retry sends the same channelOrderNo.
  const unit = await tx.esim.count({ where: { orderItem: { orderId }, id: { lte: esim.id } } });
  return tx.providerPurchase.create({
    data: {
      esimId: esim.id,
      idempotencyKey: randomUUID(),
      channelOrderNo: `${ORDER_PREFIX[order.channel]}-${order.externalOrderId}-${unit}`,
    },
  });
}
