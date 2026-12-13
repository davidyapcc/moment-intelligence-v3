import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import type { RefundStatus } from '../../generated/prisma/enums.js';
import type {
  ChannelOrder,
  ChannelOrderState,
  ChannelReturn,
  ChannelSettlementEntry,
  OrderFeed,
  ParsedPush,
  ReturnFeed,
  SettlementFeed,
} from '../channel-adapters.js';
import { parseResponse, type ShopeeClient, ShopeeError } from './shopee-client.js';
import { parseShopeePush } from './shopee-push.js';
import { verifyPushSignature } from './shopee-signing.js';

const PATHS = {
  orderList: '/api/v2/order/get_order_list',
  orderDetail: '/api/v2/order/get_order_detail',
  escrowDetail: '/api/v2/payment/get_escrow_detail',
  escrowList: '/api/v2/payment/get_escrow_list',
  returnDetail: '/api/v2/returns/get_return_detail',
} as const;

// developer-guide/31. IN_CANCEL (the buyer asked to cancel, the seller has not answered) buys
// nothing yet; if the seller refuses, a later push brings READY_TO_SHIP back.
const ORDER_STATES: Record<string, ChannelOrderState> = {
  UNPAID: 'AWAITING_PAYMENT',
  PENDING: 'AWAITING_PAYMENT',
  INVOICE_PENDING: 'AWAITING_PAYMENT',
  IN_CANCEL: 'AWAITING_PAYMENT',
  READY_TO_SHIP: 'READY',
  PROCESSED: 'READY',
  RETRY_SHIP: 'READY',
  SHIPPED: 'READY',
  TO_CONFIRM_RECEIVE: 'READY',
  TO_RETURN: 'READY',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
};

const RETURN_STATES: Record<string, RefundStatus> = {
  REQUESTED: 'REQUESTED',
  PROCESSING: 'REQUESTED',
  JUDGING: 'REQUESTED',
  SELLER_DISPUTE: 'REQUESTED',
  ACCEPTED: 'APPROVED',
  CANCELLED: 'REJECTED',
  CLOSED: 'REJECTED',
};

const orderDetailSchema = z.object({
  order_list: z
    .array(
      z.object({
        order_sn: z.string().min(1),
        order_status: z.enum(Object.keys(ORDER_STATES) as [string, ...string[]]),
        create_time: z.number().int(),
        item_list: z.array(
          z.object({
            item_sku: z.string(),
            model_id: z.number().int(),
            model_sku: z.string(),
            model_quantity_purchased: z.number().int().positive(),
            model_original_price: z.number().nonnegative(),
            model_discounted_price: z.number().nonnegative(),
            order_item_id: z.number().int(),
            // Unique per line even inside a bundle deal, where order_item_id may repeat (added 2026-07).
            line_item_id: z.number().int().optional(),
          }),
        ),
      }),
    )
    .length(1),
});

const orderListSchema = z.object({
  order_list: z.array(z.object({ order_sn: z.string().min(1) })),
  more: z.boolean(),
  next_cursor: z.string(),
});

// A fee may be missing (0) or, as a rebate, negative; only positive fees get their own entry.
const escrowDetailSchema = z.object({
  order_income: z.object({
    escrow_amount: z.number(),
    commission_fee: z.number().default(0),
    service_fee: z.number().default(0),
    seller_transaction_fee: z.number().default(0),
  }),
});
const escrowListSchema = z.object({ escrow_list: z.array(z.object({ order_sn: z.string() })), more: z.boolean() });

const returnDetailSchema = z.object({
  return_sn: z.string().min(1),
  order_sn: z.string().min(1),
  status: z.enum(Object.keys(RETURN_STATES) as [string, ...string[]]),
  refund_amount: z.number().nonnegative(),
  item: z
    .array(
      z.object({
        model_id: z.number().int(),
        item_sku: z.string(),
        variation_sku: z.string(),
        // The docs call it "Amount of this item"; read as the quantity returned.
        amount: z.number().int().positive(),
        item_price: z.number().nonnegative(),
        // Only for shops whitelisted for partial-quantity returns.
        refund_amount: z.number().nonnegative().optional(),
      }),
    )
    .min(1),
});

const FEES = [
  ['commission_fee', 'Commission fee'],
  ['service_fee', 'Service fee'],
  ['seller_transaction_fee', 'Transaction fee'],
] as const;
const PAGE_SIZE = 100;
const MAX_ESCROW_PAGES = 50;
// get_order_list takes at most 15 days per call; get_escrow_list documents no cap, so it gets the same windows.
const MAX_WINDOW_SECONDS = 15 * 24 * 3600;

/** Shopee orders, money and returns, mapped to our shapes (ADR 0010). */
export class ShopeeFeeds implements OrderFeed, SettlementFeed, ReturnFeed {
  constructor(
    private readonly client: ShopeeClient,
    private readonly partnerKey: string,
    /** The push URL exactly as registered with Shopee, never rebuilt from the request (ADR 0007). */
    private readonly callbackUrl: string,
  ) {}

  verifyPush(rawBody: Buffer, headers: IncomingHttpHeaders): boolean {
    return verifyPushSignature(this.partnerKey, this.callbackUrl, rawBody, headers.authorization);
  }

  parsePush(rawBody: Buffer): ParsedPush {
    return parseShopeePush(rawBody);
  }

  async fetchOrder(externalOrderId: string): Promise<ChannelOrder> {
    const order = await this.orderDetail(externalOrderId);
    return {
      externalOrderId: order.order_sn,
      rawStatus: order.order_status,
      state: ORDER_STATES[order.order_status],
      placedAt: new Date(order.create_time * 1000),
      lines: order.item_list.map((line) => ({
        // An item without variations has model_id 0 and only an item_sku.
        sellerSku: line.model_sku || line.item_sku,
        externalSkuId: line.model_id ? String(line.model_id) : null,
        quantity: line.model_quantity_purchased,
        // The discounted price is 0 in bundle deals; the original price is then the best per-unit figure.
        unitPriceMyr: money(line.model_discounted_price || line.model_original_price),
        externalLineIds: [String(line.line_item_id ?? line.order_item_id)],
      })),
    };
  }

  /**
   * The order_sns of orders updated in [since, until], for catching up on missed pushes (ADR 0012).
   * Longer ranges are read in 15-day windows, following next_cursor within each.
   */
  async listUpdatedOrders(since: Date, until: Date): Promise<string[]> {
    const orderSns = new Set<string>();
    for (const [from, to] of windows(toSeconds(since), toSeconds(until))) {
      let cursor = '';
      do {
        const query = { time_range_field: 'update_time', time_from: from, time_to: to, page_size: PAGE_SIZE, cursor };
        const response = await this.client.shopCall(PATHS.orderList, { method: 'GET', query });
        const page = parseResponse(orderListSchema, response, PATHS.orderList);
        for (const order of page.order_list) orderSns.add(order.order_sn);
        if (page.more && !page.next_cursor) throw new ShopeeError(`Shopee ${PATHS.orderList} said there is more but sent no cursor`, false);
        cursor = page.more ? page.next_cursor : '';
      } while (cursor);
    }
    return [...orderSns];
  }

  /** Shopee has no API to mark a virtual item delivered (ADR 0010), so there is nothing to call. */
  async markDelivered(): Promise<void> {}

  /**
   * CHANNEL_INCOME = escrow + the three main fees, plus a FEE entry for each, so the entries sum to
   * exactly escrow_amount (ADR 0010). Final once the payout is in get_escrow_list.
   */
  async fetchSettlement(externalOrderId: string): Promise<ChannelSettlementEntry[]> {
    const response = await this.client.shopCall(PATHS.escrowDetail, { method: 'GET', query: { order_sn: externalOrderId } });
    const income = parseResponse(escrowDetailSchema, response, PATHS.escrowDetail).order_income;
    const isFinal = await this.isReleased(externalOrderId);

    const fees = FEES.map(([field, label]) => ({ cents: toCents(income[field]), label })).filter((fee) => fee.cents > 0);
    const incomeCents = fees.reduce((sum, fee) => sum + fee.cents, toCents(income.escrow_amount));
    // Income may not be negative (SettlementEntry CHECK). Escrow below the fees means refunds and
    // adjustments took more than the sale, so the shortfall is booked as money back to the buyer.
    const shortfall: ChannelSettlementEntry[] =
      incomeCents < 0 ? [{ kind: 'BUYER_REFUND', amountMyr: fromCents(incomeCents), label: 'Escrow below zero after refunds and adjustments', isFinal }] : [];
    return [
      { kind: 'CHANNEL_INCOME', amountMyr: fromCents(Math.max(incomeCents, 0)), label: 'Escrow amount before fees', isFinal },
      ...fees.map((fee) => ({ kind: 'FEE' as const, amountMyr: fromCents(-fee.cents), label: fee.label, isFinal })),
      ...shortfall,
    ];
  }

  async fetchReturn(externalReturnId: string): Promise<ChannelReturn> {
    const response = await this.client.shopCall(PATHS.returnDetail, { method: 'GET', query: { return_sn: externalReturnId } });
    const detail = parseResponse(returnDetailSchema, response, PATHS.returnDetail);
    const refunds = lineRefundCents(detail);
    return {
      externalReturnId: detail.return_sn,
      externalOrderId: detail.order_sn,
      rawStatus: detail.status,
      state: RETURN_STATES[detail.status],
      buyerRefundMyr: money(detail.refund_amount),
      lines: detail.item.map((item, i) => ({
        sellerSku: item.variation_sku || item.item_sku,
        externalSkuId: item.model_id ? String(item.model_id) : null,
        quantity: item.amount,
        refundMyr: fromCents(refunds[i]),
        // Shopee returns name the model, not the order line (ADR 0010).
        externalLineIds: [],
      })),
    };
  }

  private async orderDetail(orderSn: string): Promise<z.infer<typeof orderDetailSchema>['order_list'][number]> {
    const response = await this.client.shopCall(PATHS.orderDetail, {
      method: 'GET',
      // Without request_order_status_pending, Shopee hides PENDING behind older statuses.
      query: { order_sn_list: orderSn, response_optional_fields: 'item_list', request_order_status_pending: 'true' },
    });
    return parseResponse(orderDetailSchema, response, PATHS.orderDetail).order_list[0];
  }

  /**
   * Escrow is released only after an order completes, and get_escrow_list can only be searched by
   * release time, so a completed order's payouts are scanned from when it was placed until now.
   * shortcut: scans every payout since the order was placed, in 15-day windows of 100 per page; at
   * higher volume, keep released order_sns from one scan per day instead.
   */
  private async isReleased(orderSn: string): Promise<boolean> {
    const order = await this.orderDetail(orderSn);
    if (order.order_status !== 'COMPLETED') return false;
    for (const [from, to] of windows(order.create_time, toSeconds(new Date()))) {
      if (await this.releasedBetween(orderSn, from, to)) return true;
    }
    return false;
  }

  private async releasedBetween(orderSn: string, from: number, to: number): Promise<boolean> {
    const range = { release_time_from: from, release_time_to: to, page_size: PAGE_SIZE };
    for (let page = 1; page <= MAX_ESCROW_PAGES; page += 1) {
      const response = await this.client.shopCall(PATHS.escrowList, { method: 'GET', query: { ...range, page_no: page } });
      const { escrow_list, more } = parseResponse(escrowListSchema, response, PATHS.escrowList);
      if (escrow_list.some((escrow) => escrow.order_sn === orderSn)) return true;
      if (!more) return false;
    }
    throw new ShopeeError(`Shopee escrow list for ${orderSn} runs past ${MAX_ESCROW_PAGES} pages`, false);
  }
}

/**
 * Each line's refund: Shopee's own per-item figure when it sends one (whitelisted shops only),
 * otherwise the total refund split by item_price x amount, the last line taking the rounding,
 * so the lines always add up to refund_amount.
 */
function lineRefundCents(detail: z.infer<typeof returnDetailSchema>): number[] {
  if (detail.item.every((item) => item.refund_amount !== undefined)) return detail.item.map((item) => toCents(item.refund_amount!));
  const total = toCents(detail.refund_amount);
  const weights = detail.item.map((item) => item.item_price * item.amount);
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const shares = weights.map((weight) => (weightSum > 0 ? Math.floor((total * weight) / weightSum) : 0));
  const rest = total - shares.reduce((sum, share) => sum + share, 0);
  return shares.map((share, i) => (i === shares.length - 1 ? share + rest : share));
}

/** Splits [from, to] (Unix seconds) into consecutive windows of at most MAX_WINDOW_SECONDS. */
function windows(from: number, to: number): [number, number][] {
  const result: [number, number][] = [];
  for (let start = from; start < to; start += MAX_WINDOW_SECONDS) result.push([start, Math.min(start + MAX_WINDOW_SECONDS, to)]);
  return result;
}

const toSeconds = (date: Date): number => Math.floor(date.getTime() / 1000);
const toCents = (amount: number): number => Math.round(amount * 100);
const fromCents = (cents: number): string => (cents / 100).toFixed(2);
const money = (amount: number): string => fromCents(toCents(amount));
