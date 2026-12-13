import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { RefundStatus } from '../../generated/prisma/enums.js';
import type {
  ChannelAdapters,
  ChannelOrder,
  ChannelOrderState,
  ChannelReturn,
  ChannelSettlementEntry,
  ListingDraft,
  ListingPublisher,
  MarketplaceChannel,
  OrderFeed,
  ParsedPush,
  PriceUpdate,
  PublishedListing,
  ReturnFeed,
  SettlementFeed,
} from '../channel-adapters.js';
import { parseLazadaPush } from '../lazada/lazada-push.js';
import { parseShopeePush } from '../shopee/shopee-push.js';

/** A push as the platform would POST it: the exact bytes and the signature header. */
export interface StubPush {
  rawBody: Buffer;
  headers: IncomingHttpHeaders;
}

export interface CannedOrderInput {
  externalOrderId?: string;
  state?: ChannelOrderState;
  placedAt?: Date;
  lines: { sellerSku: string; quantity: number; unitPriceMyr: string; externalSkuId?: string | null }[];
}

export interface CannedReturnInput {
  state?: RefundStatus;
  /** Defaults to every unit of every line. */
  lines?: { sellerSku: string; quantity: number }[];
}

const ORDER_STATUS: Record<MarketplaceChannel, Record<ChannelOrderState, string>> = {
  SHOPEE: { AWAITING_PAYMENT: 'UNPAID', READY: 'READY_TO_SHIP', CANCELLED: 'CANCELLED', COMPLETED: 'COMPLETED' },
  LAZADA: { AWAITING_PAYMENT: 'unpaid', READY: 'pending', CANCELLED: 'canceled', COMPLETED: 'confirmed' },
};

const RETURN_STATUS: Record<MarketplaceChannel, Record<RefundStatus, string>> = {
  SHOPEE: { REQUESTED: 'REQUESTED', APPROVED: 'ACCEPTED', REJECTED: 'CLOSED' },
  LAZADA: { REQUESTED: 'REFUND_INIT', APPROVED: 'REFUND_SUCCESS', REJECTED: 'REFUND_REJECTED' },
};

// Canned fee rates, in percent of the order total. Not the platforms' real rates.
const SHOPEE_FEES = [
  ['Commission fee', 8],
  ['Service fee', 4],
  ['Transaction fee', 3],
] as const;
const LAZADA_FEES = [
  ['Commission', 8],
  ['Payment Fee', 2],
] as const;

const STUB_SHOP_ID = 100001;
const STUB_SELLER_ID = '200001';

/**
 * In-memory Shopee or Lazada for tests and local runs (CHANNEL_MODE=stub). It keeps what was
 * published, serves canned orders, settlements and returns, and emits pushes shaped like the
 * platform's with ADR 0007 dedupe keys. Pushes carry an HMAC of the raw body, not the platform's
 * real signing (DAV-17, DAV-18).
 *
 * shortcut: state lives in memory only, so after a restart ids stored in the database (a published
 * item, an order) are unknown to the stub; persist it if local runs need to survive restarts.
 */
export class StubChannel implements ListingPublisher, OrderFeed, SettlementFeed, ReturnFeed {
  /** Published listings by externalItemId, with prices as last set. */
  readonly published = new Map<string, ListingDraft & { externalItemId: string }>();
  readonly priceUpdates: { externalItemId: string; prices: PriceUpdate[] }[] = [];
  readonly deliveries: { externalOrderId: string; externalLineIds: string[] }[] = [];
  private readonly orders = new Map<string, ChannelOrder>();
  private readonly updatedAt = new Map<string, Date>();
  private readonly settlements = new Map<string, ChannelSettlementEntry[]>();
  private readonly returns = new Map<string, ChannelReturn>();
  private queuedError?: Error;

  constructor(
    readonly channel: MarketplaceChannel,
    private readonly pushSecret: string,
  ) {}

  /** The next adapter call that talks to the "platform" rejects with this error. */
  failNext(error: Error): void {
    this.queuedError = error;
  }

  // ListingPublisher -------------------------------------------------------

  async publish(listing: ListingDraft): Promise<PublishedListing> {
    this.throwQueuedError();
    if (listing.externalItemId !== null) this.publishedItem(listing.externalItemId);
    const externalItemId = listing.externalItemId ?? this.nextId('ITEM');
    const variations = listing.variations.map((v) => ({ ...v, externalSkuId: v.externalSkuId ?? this.nextId('SKU') }));
    this.published.set(externalItemId, { ...listing, externalItemId, variations });
    return { externalItemId, skus: variations.map(({ sellerSku, externalSkuId }) => ({ sellerSku, externalSkuId })) };
  }

  async updatePrices(externalItemId: string, prices: PriceUpdate[]): Promise<void> {
    this.throwQueuedError();
    const item = this.publishedItem(externalItemId);
    const unknown = prices.find((p) => !item.variations.some((v) => v.externalSkuId === p.externalSkuId));
    if (unknown) throw new Error(`Stub ${this.channel} item ${externalItemId} has no SKU ${unknown.externalSkuId}`);
    const priceOf = new Map(prices.map((p) => [p.externalSkuId, p.priceMyr]));
    const variations = item.variations.map((v) => ({ ...v, priceMyr: priceOf.get(v.externalSkuId!) ?? v.priceMyr }));
    this.published.set(externalItemId, { ...item, variations });
    this.priceUpdates.push({ externalItemId, prices });
  }

  // OrderFeed ---------------------------------------------------------------

  verifyPush(rawBody: Buffer, headers: IncomingHttpHeaders): boolean {
    const given = Buffer.from(String(headers.authorization ?? ''));
    const expected = Buffer.from(this.sign(rawBody));
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  parsePush(rawBody: Buffer): ParsedPush {
    return this.channel === 'SHOPEE' ? parseShopeePush(rawBody) : parseLazadaPush(rawBody);
  }

  async fetchOrder(externalOrderId: string): Promise<ChannelOrder> {
    this.throwQueuedError();
    return structuredClone(this.getOrder(externalOrderId));
  }

  async listUpdatedOrders(since: Date, until: Date): Promise<string[]> {
    this.throwQueuedError();
    return [...this.updatedAt].filter(([, at]) => at >= since && at <= until).map(([externalOrderId]) => externalOrderId);
  }

  async markDelivered(externalOrderId: string, externalLineIds: string[]): Promise<void> {
    this.throwQueuedError();
    this.getOrder(externalOrderId);
    this.deliveries.push({ externalOrderId, externalLineIds });
  }

  // SettlementFeed ----------------------------------------------------------

  async fetchSettlement(externalOrderId: string): Promise<ChannelSettlementEntry[]> {
    this.throwQueuedError();
    return structuredClone(this.settlements.get(externalOrderId) ?? []);
  }

  // ReturnFeed --------------------------------------------------------------

  async fetchReturn(externalReturnId: string): Promise<ChannelReturn> {
    this.throwQueuedError();
    return structuredClone(this.getReturn(externalReturnId));
  }

  // Test controls -----------------------------------------------------------

  /** Adds an order (READY by default). Lazada gets one line id per unit, Shopee one per line, like the platforms. */
  addOrder(input: CannedOrderInput): ChannelOrder {
    const state = input.state ?? 'READY';
    const order: ChannelOrder = {
      externalOrderId: input.externalOrderId ?? this.nextId('ORDER'),
      rawStatus: ORDER_STATUS[this.channel][state],
      state,
      placedAt: input.placedAt ?? new Date(),
      lines: input.lines.map((line) => ({
        sellerSku: line.sellerSku,
        externalSkuId: line.externalSkuId ?? null,
        quantity: line.quantity,
        unitPriceMyr: line.unitPriceMyr,
        externalLineIds: Array.from({ length: this.channel === 'LAZADA' ? line.quantity : 1 }, () => this.nextId('LINE')),
      })),
    };
    this.orders.set(order.externalOrderId, order);
    this.updatedAt.set(order.externalOrderId, new Date());
    return structuredClone(order);
  }

  setOrderState(externalOrderId: string, state: ChannelOrderState): void {
    const order = this.getOrder(externalOrderId);
    this.orders.set(externalOrderId, { ...order, state, rawStatus: ORDER_STATUS[this.channel][state] });
    this.updatedAt.set(externalOrderId, new Date());
  }

  /**
   * Sets the money received for an order, replacing what was there. Without entries it uses
   * ADR 0010's mapping on canned fee rates: Shopee income plus three fees, Lazada item price
   * credit plus commission and payment fee.
   */
  setSettlement(externalOrderId: string, options: { isFinal?: boolean; entries?: ChannelSettlementEntry[] } = {}): ChannelSettlementEntry[] {
    const entries = options.entries ?? this.cannedSettlement(this.getOrder(externalOrderId), options.isFinal ?? false);
    this.settlements.set(externalOrderId, entries);
    return structuredClone(entries);
  }

  /** Adds a return (REQUESTED by default) refunding the units at the order's unit prices. */
  addReturn(externalOrderId: string, input: CannedReturnInput = {}): ChannelReturn {
    const order = this.getOrder(externalOrderId);
    const state = input.state ?? 'REQUESTED';
    const wanted = input.lines ?? order.lines.map(({ sellerSku, quantity }) => ({ sellerSku, quantity }));
    const lines = wanted.map(({ sellerSku, quantity }) => {
      const line = order.lines.find((l) => l.sellerSku === sellerSku);
      if (!line || quantity < 1 || quantity > line.quantity) {
        throw new Error(`Stub order ${externalOrderId} cannot return ${quantity} of ${sellerSku}`);
      }
      return {
        sellerSku,
        externalSkuId: line.externalSkuId,
        quantity,
        refundMyr: fromCents(toCents(line.unitPriceMyr) * quantity),
        externalLineIds: this.channel === 'LAZADA' ? line.externalLineIds.slice(0, quantity) : [],
      };
    });
    const ret: ChannelReturn = {
      externalReturnId: this.nextId('RETURN'),
      externalOrderId,
      rawStatus: RETURN_STATUS[this.channel][state],
      state,
      buyerRefundMyr: fromCents(lines.reduce((sum, l) => sum + toCents(l.refundMyr), 0)),
      lines,
    };
    this.returns.set(ret.externalReturnId, ret);
    return structuredClone(ret);
  }

  setReturnState(externalReturnId: string, state: RefundStatus): void {
    const ret = this.getReturn(externalReturnId);
    this.returns.set(externalReturnId, { ...ret, state, rawStatus: RETURN_STATUS[this.channel][state] });
  }

  /** The order-status push for the order's current status; the same updateTime gives the same dedupe key. */
  orderPush(externalOrderId: string, updateTime = nowSeconds()): StubPush {
    const order = this.getOrder(externalOrderId);
    if (this.channel === 'SHOPEE') {
      const data = { ordersn: order.externalOrderId, status: order.rawStatus, completed_scenario: '', update_time: updateTime };
      return this.signedPush({ data, shop_id: STUB_SHOP_ID, code: 3, timestamp: updateTime });
    }
    const data = {
      order_status: order.rawStatus,
      trade_order_id: order.externalOrderId,
      trade_order_line_id: order.lines[0]?.externalLineIds[0] ?? '',
      status_update_time: updateTime,
    };
    return this.signedPush({ seller_id: STUB_SELLER_ID, message_type: 0, data, timestamp: updateTime, site: 'lazada_my' });
  }

  /** The return push for the return's current status. */
  returnPush(externalReturnId: string, updateTime = nowSeconds()): StubPush {
    const ret = this.getReturn(externalReturnId);
    if (this.channel === 'SHOPEE') {
      const updated_values = [{ update_field: 'status', old_value: '', new_value: ret.rawStatus, update_time: updateTime }];
      const data = { order_sn: ret.externalOrderId, return_sn: ret.externalReturnId, updated_values };
      return this.signedPush({ data, shop_id: STUB_SHOP_ID, code: 29, timestamp: updateTime });
    }
    const data = {
      reverse_order_id: ret.externalReturnId,
      reverse_order_line_id: `${ret.externalReturnId}-1`,
      reverse_status: ret.rawStatus,
      trade_order_id: ret.externalOrderId,
      trade_order_line_id: ret.lines[0]?.externalLineIds[0] ?? '',
      status_update_time: updateTime,
    };
    return this.signedPush({ seller_id: STUB_SELLER_ID, message_type: 10, data, timestamp: updateTime, site: 'lazada_my' });
  }

  // Internals ---------------------------------------------------------------

  private cannedSettlement(order: ChannelOrder, isFinal: boolean): ChannelSettlementEntry[] {
    const totalCents = order.lines.reduce((sum, l) => sum + toCents(l.unitPriceMyr) * l.quantity, 0);
    const [incomeLabel, fees] = this.channel === 'SHOPEE' ? ['Order income', SHOPEE_FEES] : ['Item Price Credit', LAZADA_FEES];
    const feeEntries = fees.map(([label, percent]) => ({
      kind: 'FEE' as const,
      amountMyr: fromCents(-Math.round((totalCents * percent) / 100)),
      label,
      isFinal,
    }));
    return [{ kind: 'CHANNEL_INCOME', amountMyr: fromCents(totalCents), label: incomeLabel, isFinal }, ...feeEntries];
  }

  private signedPush(body: Record<string, unknown>): StubPush {
    const rawBody = Buffer.from(JSON.stringify(body));
    return { rawBody, headers: { 'content-type': 'application/json', authorization: this.sign(rawBody) } };
  }

  private sign(rawBody: Buffer): string {
    return createHmac('sha256', this.pushSecret).update(rawBody).digest('hex');
  }

  // Random, so ids never repeat across restarts while the database keeps the old ones.
  private nextId(kind: string): string {
    return `${this.channel}-${kind}-${randomUUID()}`;
  }

  private publishedItem(externalItemId: string): ListingDraft & { externalItemId: string } {
    const item = this.published.get(externalItemId);
    if (!item) throw new Error(`Stub ${this.channel} has no item ${externalItemId}`);
    return item;
  }

  private getOrder(externalOrderId: string): ChannelOrder {
    const order = this.orders.get(externalOrderId);
    if (!order) throw new Error(`Stub ${this.channel} has no order ${externalOrderId}`);
    return order;
  }

  private getReturn(externalReturnId: string): ChannelReturn {
    const ret = this.returns.get(externalReturnId);
    if (!ret) throw new Error(`Stub ${this.channel} has no return ${externalReturnId}`);
    return ret;
  }

  private throwQueuedError(): void {
    const error = this.queuedError;
    this.queuedError = undefined;
    if (error) throw error;
  }
}

/** One stub serving all four capabilities of its channel. */
export function stubAdapters(stub: StubChannel): ChannelAdapters {
  return { listings: stub, orders: stub, settlements: stub, returns: stub };
}

function toCents(myr: string): number {
  return Math.round(Number(myr) * 100);
}

function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
