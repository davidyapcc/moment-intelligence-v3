import { Prisma } from '../generated/prisma/client.js';

export function sum(amounts: Prisma.Decimal[]): Prisma.Decimal {
  return amounts.reduce((total, amount) => total.plus(amount), new Prisma.Decimal(0));
}

/**
 * Every change to an order's refunds holds its row, so two cannot take the same eSIM. NO KEY UPDATE,
 * so it does not block rows that only reference the order.
 */
export async function lockOrder(tx: Prisma.TransactionClient, orderId: number): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR NO KEY UPDATE`;
}

/** What approval does to the eSIMs: no purchase, delivery or buyer read touches them again (ADR 0015). */
export async function markRefunded(tx: Prisma.TransactionClient, esimIds: number[]): Promise<void> {
  await tx.esim.updateMany({ where: { id: { in: esimIds } }, data: { status: 'REFUNDED' } });
}

/**
 * A Shopee order cancelled after its eSIMs were created carries no return, so it is refunded here:
 * every eSIM not yet refunded, once (ADR 0015). Call with the order row locked.
 * Returns how many eSIMs were refunded.
 */
export async function recordCancellation(tx: Prisma.TransactionClient, orderId: number, externalOrderId: string): Promise<number> {
  const externalRefundId = `CANCEL-${externalOrderId}`;
  if (await tx.refund.findUnique({ where: { channel_externalRefundId: { channel: 'SHOPEE', externalRefundId } } })) return 0;
  const esims = await tx.esim.findMany({
    where: { orderItem: { orderId }, status: { not: 'REFUNDED' } },
    select: { id: true, orderItem: { select: { unitPriceMyr: true } } },
  });
  if (esims.length === 0) return 0;
  const esimIds = esims.map((esim) => esim.id);

  // A return still waiting for a decision gives its eSIMs up; one left with none is closed.
  await tx.refundItem.deleteMany({ where: { esimId: { in: esimIds }, status: 'REQUESTED' } });
  await tx.refund.updateMany({ where: { orderId, status: 'REQUESTED', items: { none: {} } }, data: { status: 'REJECTED' } });

  await tx.refund.create({
    data: {
      channel: 'SHOPEE',
      externalRefundId,
      orderId,
      status: 'APPROVED',
      buyerRefundMyr: sum(esims.map((esim) => esim.orderItem.unitPriceMyr)),
      items: { create: esimIds.map((esimId) => ({ esimId })) },
    },
  });
  await markRefunded(tx, esimIds);
  return esimIds.length;
}
