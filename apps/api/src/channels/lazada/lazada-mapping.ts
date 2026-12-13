import { z } from 'zod';
import type { RefundStatus } from '../../generated/prisma/enums.js';
import type {
  ChannelOrder,
  ChannelOrderLine,
  ChannelOrderState,
  ChannelReturn,
  ChannelReturnLine,
  ChannelSettlementEntry,
} from '../channel-adapters.js';
import { LazadaError, lazadaId, lazadaNumber } from './lazada-client.js';

// Lazada shapes to ours (ADR 0010 rules 5 and 6). Fields are those of API /order/get,
// /order/items/get, /finance/transaction/details/get and /order/reverse/return/detail/list.

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export const orderSchema = z.object({ order_id: lazadaId, created_at: z.string().min(1) });

export const orderItemSchema = z.object({
  order_item_id: lazadaId,
  status: z.string().min(1),
  sku: z.string().min(1),
  sku_id: lazadaId.nullish(),
  item_price: lazadaNumber.pipe(z.number().nonnegative()),
  currency: z.string().nullish(),
});

type LazadaOrder = z.infer<typeof orderSchema>;
type LazadaOrderItem = z.infer<typeof orderItemSchema>;

const UNPAID = 'unpaid';
const CANCELED = 'canceled';
const CONFIRMED = 'confirmed';

/**
 * Lazada returns one item per unit with no order status; items of the same SKU and price
 * become one line, keeping every order_item_id. Cancelled units are owed nothing and are left
 * out of the lines. The state: CANCELLED when every item is cancelled, AWAITING_PAYMENT while
 * any is unpaid, COMPLETED when the rest are all confirmed, otherwise READY (every remaining
 * item is pending or later).
 */
export function toChannelOrder(order: LazadaOrder, items: LazadaOrderItem[]): ChannelOrder {
  if (items.length === 0) throw new LazadaError(`Lazada order ${order.order_id} has no items`, true);
  const foreign = items.find((item) => item.currency && item.currency.toUpperCase() !== 'MYR');
  if (foreign) throw new LazadaError(`Lazada order ${order.order_id} is in ${foreign.currency}, not MYR`, false);

  const live = items.filter((item) => item.status !== CANCELED);
  const lines = new Map<string, ChannelOrderLine>();
  for (const item of live) {
    const unitPriceMyr = item.item_price.toFixed(2);
    const key = `${item.sku}\u0000${unitPriceMyr}`;
    const line = lines.get(key);
    lines.set(key, {
      sellerSku: item.sku,
      externalSkuId: line?.externalSkuId ?? item.sku_id ?? null,
      quantity: (line?.quantity ?? 0) + 1,
      unitPriceMyr,
      externalLineIds: [...(line?.externalLineIds ?? []), item.order_item_id],
    });
  }

  return {
    externalOrderId: order.order_id,
    rawStatus: [...new Set(items.map((item) => item.status))].sort().join(','),
    state: orderState(items, live),
    placedAt: parseLazadaTime(order.created_at),
    lines: [...lines.values()],
  };
}

function orderState(items: LazadaOrderItem[], live: LazadaOrderItem[]): ChannelOrderState {
  if (live.length === 0) return 'CANCELLED';
  if (items.some((item) => item.status === UNPAID)) return 'AWAITING_PAYMENT';
  if (live.every((item) => item.status === CONFIRMED)) return 'COMPLETED';
  return 'READY';
}

/** Lazada order times look like "2014-10-15 18:36:05 +0800". */
export function parseLazadaTime(value: string): Date {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-])(\d{2}):?(\d{2})$/.exec(value.trim());
  const date = match ? new Date(`${match[1]}T${match[2]}${match[3]}${match[4]}:${match[5]}`) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new LazadaError(`Lazada sent an unreadable time "${value}"`, true);
  return date;
}

// ---------------------------------------------------------------------------
// Money received
// ---------------------------------------------------------------------------

export const transactionSchema = z.object({
  amount: lazadaNumber,
  fee_type: z.union([z.string(), z.number()]).transform(String),
  fee_name: z.string().nullish(),
  transaction_type: z.string().nullish(),
  paid_status: z.string().nullish(),
});

type Transaction = z.infer<typeof transactionSchema>;
type EntryKind = ChannelSettlementEntry['kind'];

// fee_type codes (DOC 120956) named in ADR 0010; any other code is classed by its sign.
const KIND_BY_FEE_TYPE: Readonly<Record<string, EntryKind>> = {
  '13': 'CHANNEL_INCOME', // Item Price Credit
  '14': 'BUYER_REFUND', // Reversal Item Price
  '16': 'FEE', // Commission
  '3': 'FEE', // Payment Fee
  '117': 'FEE', // Promotional Charges
  '118': 'FEE',
  '209': 'FEE',
};

/** One settlement entry per finance transaction; final once Lazada has paid it out. */
export function toSettlementEntry(transaction: Transaction): ChannelSettlementEntry {
  const cents = Math.round(transaction.amount * 100);
  const known = KIND_BY_FEE_TYPE[transaction.fee_type];
  // The SettlementEntry CHECK wants income >= 0 and fees/refunds <= 0; an adjustment of the
  // other sign (a commission given back) is classed by its sign instead.
  const fitsSign = known === 'CHANNEL_INCOME' ? cents >= 0 : cents <= 0;
  const kind = known && fitsSign ? known : cents >= 0 ? 'CHANNEL_INCOME' : 'FEE';
  return {
    kind,
    amountMyr: fromCents(cents),
    label: transaction.fee_name || transaction.transaction_type || `fee_type ${transaction.fee_type}`,
    isFinal: /^(paid|yes)$/i.test(transaction.paid_status?.trim() ?? ''),
  };
}

// ---------------------------------------------------------------------------
// Returns
// ---------------------------------------------------------------------------

const reverseLineSchema = z.object({
  reverse_order_line_id: lazadaId,
  trade_order_line_id: lazadaId,
  reverse_status: z.string().min(1),
  seller_sku_id: z.string().min(1),
  platform_sku_id: lazadaId.nullish(),
  // In cents (except VND), unlike the order APIs' decimal strings.
  refund_amount: lazadaNumber.pipe(z.number().int().nonnegative()),
});

export const reverseOrderSchema = z.object({
  reverse_order_id: lazadaId,
  trade_order_id: lazadaId,
  reverseOrderLineDTOList: z.array(reverseLineSchema).min(1),
});

type ReverseOrder = z.infer<typeof reverseOrderSchema>;

// Both vocabularies: the reverse-order APIs' (DOC 121372, API /reverse/getreverseordersforseller)
// and the type 10 push's (DOC 120232). Anything else is still in progress.
const APPROVED_STATUSES = new Set([
  'SELLER_AGREE_REFUND',
  'CANCEL_SUCCESS',
  'CANCEL_REFUND_ISSUED',
  'REFUND_PENDING',
  'REFUND_SUCCESS',
  'RTW_REFUND_PENDING',
]);
const REJECTED_STATUSES = new Set([
  'REQUEST_REJECT',
  'REQUEST_CANCEL',
  'REFUND_REJECTED',
  'RTM_CANCELED',
  'RTW_CANCELED',
  'RTW_REJECT',
]);

/** A reverse status, from the API or a push, as our refund state. */
export function lazadaRefundState(reverseStatus: string): RefundStatus {
  if (APPROVED_STATUSES.has(reverseStatus)) return 'APPROVED';
  if (REJECTED_STATUSES.has(reverseStatus)) return 'REJECTED';
  return 'REQUESTED';
}

/**
 * One reverse line per unit; lines of the same seller SKU are grouped. Rejected units are left out
 * of the lines, unless every unit was rejected, when the lines name them with nothing refunded.
 * The return is REQUESTED while any unit is, else APPROVED if any unit was, else REJECTED.
 */
export function toChannelReturn(reverse: ReverseOrder): ChannelReturn {
  const units = reverse.reverseOrderLineDTOList.map((line) => ({ line, state: lazadaRefundState(line.reverse_status) }));
  const open = units.filter((u) => u.state !== 'REJECTED');
  const lines = new Map<string, ChannelReturnLine & { cents: number }>();
  for (const { line, state } of open.length > 0 ? open : units) {
    const previous = lines.get(line.seller_sku_id);
    const cents = (previous?.cents ?? 0) + (state === 'REJECTED' ? 0 : line.refund_amount);
    lines.set(line.seller_sku_id, {
      sellerSku: line.seller_sku_id,
      externalSkuId: previous?.externalSkuId ?? line.platform_sku_id ?? null,
      quantity: (previous?.quantity ?? 0) + 1,
      cents,
      refundMyr: fromCents(cents),
      externalLineIds: [...(previous?.externalLineIds ?? []), line.trade_order_line_id],
    });
  }

  const states = units.map((u) => u.state);
  const state: RefundStatus = states.includes('REQUESTED') ? 'REQUESTED' : states.includes('APPROVED') ? 'APPROVED' : 'REJECTED';
  const returnLines = [...lines.values()].map(({ cents: _, ...line }) => line);
  return {
    externalReturnId: reverse.reverse_order_id,
    externalOrderId: reverse.trade_order_id,
    rawStatus: [...new Set(units.map((u) => u.line.reverse_status))].sort().join(','),
    state,
    buyerRefundMyr: fromCents([...lines.values()].reduce((sum, line) => sum + line.cents, 0)),
    lines: returnLines,
  };
}

function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}
