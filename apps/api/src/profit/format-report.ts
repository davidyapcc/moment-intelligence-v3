import type { ProfitReportRow } from './profit-report.js';

/** A report row as a short, flat line for `console.table`. Money is MYR. */
export function toTableRow({ totals, ...row }: ProfitReportRow) {
  return {
    day: row.day,
    channel: row.channel,
    destination: row.destination,
    orders: row.orders,
    'not final': row.notFinalOrders,
    income: totals.CHANNEL_INCOME,
    fees: totals.FEE,
    'buyer refunds': totals.BUYER_REFUND,
    'eSIM cost': totals.ESIM_COST,
    'provider credit': totals.PROVIDER_CREDIT,
    profit: row.profitMyr,
    bought: row.esimsBought,
    refunded: row.esimsRefunded,
    'refund rate': row.refundRate === null ? '-' : `${(row.refundRate * 100).toFixed(1)}%`,
  };
}
