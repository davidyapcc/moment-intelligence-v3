import { CANCELLED_STATUS, INCOME_ESTIMATE_LABEL, SETTLEMENT_SOURCE, type MarketplaceChannel } from '../channels/channel-adapters.js';
import { Prisma } from '../generated/prisma/client.js';
import { SettlementKind, type Channel } from '../generated/prisma/enums.js';
import { isAwaitingCredit } from '../refunds/refunds.js';

/** What an order must be loaded with to work out its profit, and to split it by destination. */
export const PROFIT_INCLUDE = {
  settlementEntries: { orderBy: { id: 'asc' } },
  refunds: {
    where: { status: 'APPROVED' },
    orderBy: { id: 'asc' },
    include: {
      items: { include: { esim: { select: { iccid: true, providerPurchases: { where: { iccid: { not: null } }, select: { id: true } } } } } },
    },
  },
  items: {
    orderBy: { id: 'asc' },
    include: {
      variation: { select: { providerProduct: { select: { countryGroup: true } } } },
      esims: { select: { id: true, status: true, iccid: true, providerPurchases: { select: { status: true, iccid: true } } } },
    },
  },
} satisfies Prisma.OrderInclude;

export type ProfitOrder = Prisma.OrderGetPayload<{ include: typeof PROFIT_INCLUDE }>;

// A marketplace's own figures already net its refunds, so they are shown and not subtracted (ADR 0016).
// `awaiting` is for an order with only our estimate, which does not net them; `none` for no entry at all, as after a cancellation.
const REFUND_NOTES = {
  SHOPEE: { included: 'Included in Shopee escrow', awaiting: 'Awaiting Shopee escrow; not in the estimate', none: 'No Shopee escrow for this order' },
  LAZADA: { included: 'In Lazada finance', awaiting: 'Awaiting Lazada finance; not in the estimate', none: 'No Lazada finance figures for this order' },
} as const;

function refundNote(channel: MarketplaceChannel, entries: ProfitOrder['settlementEntries']): string {
  const own = entries.filter((entry) => entry.source === SETTLEMENT_SOURCE[channel]);
  if (own.some((entry) => entry.label !== INCOME_ESTIMATE_LABEL)) return REFUND_NOTES[channel].included;
  return REFUND_NOTES[channel][own.length > 0 ? 'awaiting' : 'none'];
}

type Esim = ProfitOrder['items'][number]['esims'][number];

/**
 * The provider may still charge for it: not bought yet, or refunded with a purchase it accepted and has not reported on.
 * shortcut: a refunded eSIM whose create call got no answer (still CREATED) is not counted, as it cannot be told
 * from one never sent; ask the provider for the order (order/create is idempotent) if that window starts to matter.
 */
function isBeingBought({ status, providerPurchases }: Esim): boolean {
  return status === 'PENDING' || status === 'PURCHASING' || providerPurchases.some((purchase) => purchase.status === 'ACCEPTED');
}

function isCancelled(channel: Channel, channelStatus: string | null): boolean {
  return channel !== 'WEBSITE' && channelStatus === CANCELLED_STATUS[channel];
}

/**
 * Money still to move that no entry shows yet. A website order waits for every eSIM to be bought or
 * given up (a failed one awaits a retry or a refund), a cancelled order for purchases still running.
 * Other marketplace orders are estimates until the platform settles (ADR 0016).
 */
function isStillBuying({ channel, channelStatus, items }: ProfitOrder): boolean {
  const esims = items.flatMap((item) => item.esims);
  if (channel === 'WEBSITE') return esims.some((esim) => isBeingBought(esim) || esim.status === 'FAILED');
  return isCancelled(channel, channelStatus) && esims.some(isBeingBought);
}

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
  const note = channel === 'WEBSITE' ? null : refundNote(channel, settlementEntries);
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
    // No entries means not paid yet, which is not a final figure, unless the order was cancelled.
    isFinal:
      (entries.length > 0 || isCancelled(channel, order.channelStatus)) &&
      entries.every((entry) => entry.isFinal) &&
      !refunds.some((refund) => refund.items.some(isAwaitingCredit)) &&
      !isStillBuying(order),
  };
}
