// Map.groupBy: in Node 22, but newer than the ES2023 types this project targets.
/// <reference lib="es2024.collection" />
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client.js';
import { Channel, SettlementKind } from '../generated/prisma/enums.js';
import { sum } from '../refunds/refund-records.js';
import { wasBought } from '../refunds/refunds.js';
import { malaysianDay, placedBetween } from './malaysian-day.js';
import { PROFIT_INCLUDE, toOrderProfit, type ProfitOrder } from './order-profit.js';

/** What `GET /admin/reports/profit` and `pnpm report:profit` can be narrowed by. */
export const reportQuerySchema = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  channel: z.enum(Channel).optional(),
});

export type ReportQuery = z.infer<typeof reportQuerySchema>;

export interface ProfitReportRow {
  day: string;
  channel: Channel;
  /** The product's country group, e.g. "TH" or "HK|MO". */
  destination: string;
  orders: number;
  /** Orders whose figures may still move. */
  notFinalOrders: number;
  totals: Record<SettlementKind, string>;
  profitMyr: string;
  esimsBought: number;
  esimsRefunded: number;
  /** Refunded ÷ bought, to 4 places; null while nothing was bought. */
  refundRate: number | null;
}

const KINDS = Object.values(SettlementKind);
const ZERO = new Prisma.Decimal(0);

/**
 * Splits money in proportion to the weights, to the cent; the rounding remainder goes to the
 * largest weight (ADR 0017). With no weight at all, the first takes everything.
 */
export function splitByShare(amount: Prisma.Decimal, weights: Prisma.Decimal[]): Prisma.Decimal[] {
  const total = sum(weights);
  const shares = weights.map((weight) =>
    total.isZero() ? ZERO : amount.times(weight).dividedBy(total).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
  );
  const largest = weights.reduce((best, weight, index) => (weight.greaterThan(weights[best]!) ? index : best), 0);
  const remainder = amount.minus(sum(shares));
  return shares.map((share, index) => (index === largest ? share.plus(remainder) : share));
}

/** What one order adds to one destination's row. */
interface Part {
  day: string;
  channel: Channel;
  destination: string;
  isFinal: boolean;
  money: { kind: SettlementKind; amount: Prisma.Decimal }[];
  esims: ProfitOrder['items'][number]['esims'];
}

function partsOf(order: ProfitOrder): Part[] {
  const { entries, isFinal } = toOrderProfit(order);
  // Never paid: nothing was earned or spent.
  if (entries.length === 0 && order.items.every((item) => item.esims.length === 0)) return [];

  const saleValues = order.items.map((item) => item.unitPriceMyr.times(item.quantity));
  // A website refund names its eSIMs, so each one's money is split across those alone (ADR 0017).
  const namedRefunds =
    order.channel === 'WEBSITE'
      ? order.refunds.map((refund) => {
          const named = new Set(refund.items.map((refundItem) => refundItem.esimId));
          const values = order.items.map((item) => item.unitPriceMyr.times(item.esims.filter((esim) => named.has(esim.id)).length));
          return splitByShare(refund.buyerRefundMyr.negated(), values);
        })
      : [];
  // The rest of the money for the whole order is split across all items, each kind on its own so every column adds up.
  const orderShares = KINDS.map((kind) => {
    const total = sum(
      entries.filter((entry) => entry.esimId === null && entry.kind === kind).map((entry) => new Prisma.Decimal(entry.amountMyr)),
    );
    const named = order.items.map((_, index) => (kind === 'BUYER_REFUND' ? sum(namedRefunds.map((shares) => shares[index]!)) : ZERO));
    const rest = splitByShare(total.minus(sum(named)), saleValues);
    return { kind, shares: rest.map((share, index) => share.plus(named[index]!)) };
  });

  const itemParts = order.items.map((item, index) => {
    const esimIds = new Set(item.esims.map((esim) => esim.id));
    return {
      destination: item.variation.providerProduct.countryGroup,
      esims: item.esims,
      money: [
        ...orderShares.map(({ kind, shares }) => ({ kind, amount: shares[index]! })),
        ...entries
          .filter((entry) => entry.esimId !== null && esimIds.has(entry.esimId))
          .map((entry) => ({ kind: entry.kind, amount: new Prisma.Decimal(entry.amountMyr) })),
      ],
    };
  });

  const day = malaysianDay(order.placedAt);
  return [...Map.groupBy(itemParts, (part) => part.destination)].map(([destination, parts]) => ({
    day,
    channel: order.channel,
    destination,
    isFinal,
    money: parts.flatMap((part) => part.money),
    esims: parts.flatMap((part) => part.esims),
  }));
}

/** One row from the parts of its orders, one part per order. */
function toRow(parts: Part[]): ProfitReportRow {
  const { day, channel, destination } = parts[0]!;
  const money = parts.flatMap((part) => part.money);
  const esims = parts.flatMap((part) => part.esims);
  const bought = esims.filter(({ iccid, providerPurchases }) =>
    wasBought({ iccid, providerPurchases: providerPurchases.filter((purchase) => purchase.iccid !== null) }),
  );
  const refunded = bought.filter((esim) => esim.status === 'REFUNDED');
  const totalOf = (list: Part['money']) => sum(list.map((line) => line.amount)).toFixed(2);
  return {
    day,
    channel,
    destination,
    orders: parts.length,
    notFinalOrders: parts.filter((part) => !part.isFinal).length,
    totals: Object.fromEntries(KINDS.map((kind) => [kind, totalOf(money.filter((line) => line.kind === kind))])) as Record<
      SettlementKind,
      string
    >,
    profitMyr: totalOf(money),
    esimsBought: bought.length,
    esimsRefunded: refunded.length,
    refundRate: bought.length === 0 ? null : Math.round((refunded.length / bought.length) * 10_000) / 10_000,
  };
}

/** Profit by day × channel × destination, in that order (ADR 0017). Each order's figures are DAV-14's. */
export function buildProfitReport(orders: ProfitOrder[]): ProfitReportRow[] {
  const groups = Map.groupBy(orders.flatMap(partsOf), (part) => `${part.day} ${part.channel} ${part.destination}`);
  return [...groups].toSorted(([a], [b]) => a.localeCompare(b)).map(([, parts]) => toRow(parts));
}

export async function profitReport(db: Prisma.TransactionClient, { from, to, channel }: ReportQuery): Promise<ProfitReportRow[]> {
  // shortcut: loads every matching order and sums in code; aggregate in SQL (or keep daily totals) once a range outgrows memory.
  const orders = await db.order.findMany({ where: { channel, placedAt: placedBetween(from, to) }, include: PROFIT_INCLUDE });
  return buildProfitReport(orders);
}
