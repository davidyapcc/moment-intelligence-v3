import type { IncomingHttpHeaders } from 'node:http';
import type { Channel, RefundStatus, SettlementKind, SettlementSource } from '../generated/prisma/enums.js';

/**
 * What Shopee and Lazada integrations implement (ADR 0010). Adapters turn platform shapes into
 * these at the boundary, so no other code reads a Shopee or Lazada format. Money is a decimal
 * string in MYR with 2 places (e.g. "19.20"), like the Decimal(12,2) columns it ends up in.
 */

/** Channels that have adapters; the website has none. */
export type MarketplaceChannel = Extract<Channel, 'SHOPEE' | 'LAZADA'>;

export const MARKETPLACE_CHANNELS = ['SHOPEE', 'LAZADA'] as const satisfies readonly MarketplaceChannel[];

/** The source a channel's own money figures are recorded under. */
export const SETTLEMENT_SOURCE = { SHOPEE: 'SHOPEE_ESCROW', LAZADA: 'LAZADA_FINANCE' } as const satisfies Record<
  MarketplaceChannel,
  SettlementSource
>;

/** Label of the order-total income written at intake until the platform's own figures replace it (ADR 0016). */
export const INCOME_ESTIMATE_LABEL = 'Order total (estimate)';

/** The raw status (Order.channelStatus) each platform gives a wholly cancelled order. */
export const CANCELLED_STATUS = { SHOPEE: 'CANCELLED', LAZADA: 'canceled' } as const satisfies Record<MarketplaceChannel, string>;

// ---------------------------------------------------------------------------
// ListingPublisher
// ---------------------------------------------------------------------------

export interface ListingVariationDraft {
  /** The provider productCode (CONTEXT.md, Seller SKU). */
  sellerSku: string;
  /** Shopee model_id / Lazada sku_id once published, else null. */
  externalSkuId: string | null;
  /** One per tier name, in the same order. */
  tierValues: string[];
  priceMyr: string;
}

export interface ListingDraft {
  /** Null creates the item; set, it updates that item. */
  externalItemId: string | null;
  title: string;
  description: string;
  /** Up to 2 (both platforms' limit). */
  tierNames: string[];
  variations: ListingVariationDraft[];
}

export interface PublishedListing {
  externalItemId: string;
  skus: { sellerSku: string; externalSkuId: string }[];
}

export interface PriceUpdate {
  externalSkuId: string;
  sellerSku: string;
  priceMyr: string;
}

export interface ListingPublisher {
  /** Creates or updates the listing with its variations and returns the platform ids to store. */
  publish(listing: ListingDraft): Promise<PublishedListing>;
  /** Sets the prices of one item's variations; the adapter splits them into the platform's batch size. */
  updatePrices(externalItemId: string, prices: PriceUpdate[]): Promise<void>;
}

// ---------------------------------------------------------------------------
// OrderFeed
// ---------------------------------------------------------------------------

/** ORDER and RETURN say what to re-fetch; OTHER (authorization expiring, ...) is only logged. */
export type PushKind = 'ORDER' | 'RETURN' | 'OTHER';

export interface ParsedPush {
  /** Unique per (channel, message) as ADR 0007 builds it; the InboundEvent dedupe key. */
  dedupeKey: string;
  kind: PushKind;
  /** The order id (ORDER), return id (RETURN) or shop/seller id (OTHER). */
  externalId: string;
}

/** Normalised order state; eSIMs are bought only for READY (ADR 0010). */
export type ChannelOrderState = 'AWAITING_PAYMENT' | 'READY' | 'CANCELLED' | 'COMPLETED';

export interface ChannelOrderLine {
  sellerSku: string;
  /** The platform SKU id, the fallback when sellerSku matches no variation. */
  externalSkuId: string | null;
  quantity: number;
  unitPriceMyr: string;
  /** Platform line ids: one per line on Shopee, one per unit on Lazada (grouped by the adapter). */
  externalLineIds: string[];
}

export interface ChannelOrder {
  externalOrderId: string;
  /** The platform's own status, stored as Order.channelStatus. */
  rawStatus: string;
  state: ChannelOrderState;
  placedAt: Date;
  lines: ChannelOrderLine[];
}

export interface OrderFeed {
  /** Checks the push signature over the exact raw body (and, on Shopee, the configured callback URL). */
  verifyPush(rawBody: Buffer, headers: IncomingHttpHeaders): boolean;
  /** Reads a verified push; throws if the body has the wrong shape. */
  parsePush(rawBody: Buffer): ParsedPush;
  fetchOrder(externalOrderId: string): Promise<ChannelOrder>;
  /** External ids of the orders updated in the window, for the poll that backs up lost pushes (ADR 0012). */
  listUpdatedOrders(since: Date, until: Date): Promise<string[]>;
  /** Tells the platform these lines' eSIMs were delivered (Lazada digital goods; nothing on Shopee). */
  markDelivered(externalOrderId: string, externalLineIds: string[]): Promise<void>;
}

// ---------------------------------------------------------------------------
// SettlementFeed
// ---------------------------------------------------------------------------

export interface ChannelSettlementEntry {
  kind: Extract<SettlementKind, 'CHANNEL_INCOME' | 'FEE' | 'BUYER_REFUND'>;
  /** Signed MYR: income >= 0, fees and refunds <= 0 (the SettlementEntry CHECK). */
  amountMyr: string;
  /** What the platform calls it, e.g. "Commission fee". */
  label: string;
  /** False while the platform may still change the figure. */
  isFinal: boolean;
}

export interface SettlementFeed {
  /** The money received for an order so far; empty when the platform has nothing yet. */
  fetchSettlement(externalOrderId: string): Promise<ChannelSettlementEntry[]>;
}

// ---------------------------------------------------------------------------
// ReturnFeed
// ---------------------------------------------------------------------------

export interface ChannelReturnLine {
  sellerSku: string;
  externalSkuId: string | null;
  /** eSIMs of this line being returned. */
  quantity: number;
  refundMyr: string;
  /** Lazada trade order line ids (one per unit); empty on Shopee, whose returns name only the model. */
  externalLineIds: string[];
}

export interface ChannelReturn {
  externalReturnId: string;
  externalOrderId: string;
  rawStatus: string;
  state: RefundStatus;
  buyerRefundMyr: string;
  lines: ChannelReturnLine[];
}

export interface ReturnFeed {
  fetchReturn(externalReturnId: string): Promise<ChannelReturn>;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export interface ChannelAdapters {
  listings: ListingPublisher;
  orders: OrderFeed;
  settlements: SettlementFeed;
  returns: ReturnFeed;
}

/** Adapters per channel. The website has no entry: no publisher means nothing to push. */
export type ChannelRegistry = Readonly<Partial<Record<Channel, ChannelAdapters>>>;

/** Injection token for the ChannelRegistry. */
export const CHANNEL_REGISTRY = Symbol('CHANNEL_REGISTRY');
