import { Prisma } from '../generated/prisma/client.js';
import { SettlementKind, type Channel } from '../generated/prisma/enums.js';
import { isAwaitingCredit } from '../refunds/refunds.js';

/** What an order must be loaded with to work out its profit. */
export const PROFIT_INCLUDE = {
  settlementEntries: { orderBy: { id: 'asc' } },
  refunds: {
    where: { status: 'APPROVED' },
    orderBy: { id: 'asc' },
    include: {
      items: { include: { esim: { select: { iccid: true, providerPurchases: { where: { iccid: { not: null } }, select: { id: true } } } } } },
    },
  },
} satisfies Prisma.OrderInclude;

export type ProfitOrder = Prisma.OrderGetPayload<{ include: typeof PROFIT_INCLUDE }>;

// A marketplace's own figures already net its refunds, so they are shown and not subtracted (ADR 0016).
const REFUND_NOTES: Partial<Record<Channel, string>> = { SHOPEE: 'Included in Shopee escrow', LAZADA: 'In Lazada finance' };

/**
 * An order's profit in MYR: the sum of its settlement entries, each USD one converted at the order's
 * rate and rounded half-up to the cent first (ADR 0016). The report sums these (ADR 0017).
 */
export function toOrderProfit(order: ProfitOrder) {
  const { id, channel, externalOrderId, placedAt, fxRateUsdMyr, settlementEntries, refunds } = order;
  const entries = settlementEntries.map((entry) => ({
    ...entry,
    amountMyr:
      entry.currency === 'USD' ? entry.amount.times(fxRateUsdMyr).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : entry.amount,
  }));
  const sum = (list: typeof entries) => list.reduce((total, entry) => total.plus(entry.amountMyr), new Prisma.Decimal(0)).toFixed(2);
  const note = REFUND_NOTES[channel];
  return {
    orderId: id,
    channel,
    orderNo: externalOrderId,
    placedAt,
    fxRateUsdMyr: fxRateUsdMyr.toString(),
    entries: entries.map(({ kind, label, source, currency, amount, amountMyr, isFinal, esimId }) => ({
      kind,
      label,
      source,
      currency,
      amount: amount.toFixed(2),
      amountMyr: amountMyr.toFixed(2),
      isFinal,
      esimId,
    })),
    infoLines: note
      ? refunds.map((refund) => ({ refundId: refund.id, buyerRefundMyr: refund.buyerRefundMyr.toFixed(2), note }))
      : [],
    totals: Object.fromEntries(
      Object.values(SettlementKind).map((kind) => [kind, sum(entries.filter((entry) => entry.kind === kind))]),
    ) as Record<SettlementKind, string>,
    profitMyr: sum(entries),
    // No entries means not paid yet, which is not a final figure.
    isFinal:
      entries.length > 0 && entries.every((entry) => entry.isFinal) && !refunds.some((refund) => refund.items.some(isAwaitingCredit)),
  };
}
