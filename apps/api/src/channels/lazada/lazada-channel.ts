import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type {
  ChannelAdapters,
  ChannelOrder,
  ChannelReturn,
  ChannelSettlementEntry,
  ListingDraft,
  ListingPublisher,
  OrderFeed,
  ParsedPush,
  PriceUpdate,
  PublishedListing,
  ReturnFeed,
  SettlementFeed,
} from '../channel-adapters.js';
import { LISTING_DEFAULTS, type LazadaListingDefaults } from '../listing-defaults.js';
import { withShopToken } from '../shop-token.js';
import { LazadaClient, LazadaError, lazadaId, parseLazada, RATE_LIMIT_CODES } from './lazada-client.js';
import { checkLazadaListing, checkPrices, pricePayloads, productPayload, removeSkusPayload } from './lazada-listing.js';
import {
  orderItemSchema,
  orderSchema,
  reverseOrderSchema,
  toChannelOrder,
  toChannelReturn,
  toSettlementEntry,
  transactionSchema,
} from './lazada-mapping.js';
import { parseLazadaPush } from './lazada-push.js';

const skuIdsSchema = z.object({ seller_sku: z.string().min(1), sku_id: lazadaId });
const createdSchema = z.object({ item_id: lazadaId, sku_list: z.array(skuIdsSchema) });
const itemSchema = z.object({ item_id: lazadaId, skus: z.array(z.object({ SkuId: lazadaId, SellerSku: z.string().min(1) })) });

const lazadaBoolean = z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]);
const deliveredSchema = z.object({
  success: lazadaBoolean,
  errorCode: z.string().nullish(),
  errorMsg: z.string().nullish(),
  data: z
    .object({
      orders: z.array(
        z.object({
          order_item_list: z.array(
            z.object({ order_item_id: lazadaId, item_err_code: z.union([z.string(), z.number()]).transform(String), msg: z.string().nullish(), retry: lazadaBoolean.nullish() }),
          ),
        }),
      ),
    })
    .nullish(),
});

const ordersPageSchema = z.object({ orders: z.array(z.object({ order_id: lazadaId })).nullish() });

const DIGITS = /^\d+$/;
// /orders/get: at most 100 per page and an offset of at most 5000 (API /orders/get).
const ORDERS_PAGE_SIZE = 100;
const MAX_ORDERS_OFFSET = 5000;
const MIN_SPLIT_WINDOW_MS = 2000;
const TRANSACTION_PAGE_SIZE = 500;
// One order never has this many transactions; stops a loop if Lazada ever ignores `offset`.
const MAX_TRANSACTION_PAGES = 10;
// /finance/transaction/details/get wants a window under 180 days, in Malaysian dates (UTC+8).
const TRANSACTION_WINDOW_DAYS = 179;
const MALAYSIA_UTC_OFFSET_MS = 8 * 3600_000;
// Item statuses that mean the buyer has it; "confirmed" follows "delivered".
const DELIVERED_STATUSES = new Set(['delivered', 'confirmed']);
const DAY_MS = 24 * 3600_000;

/** Returns a usable access token for the shop (withShopToken in the app). */
export type AccessTokenSource = () => Promise<string>;

/** Lazada MY behind the four channel interfaces (ADR 0010); one instance serves one seller. */
export class LazadaChannel implements ListingPublisher, OrderFeed, SettlementFeed, ReturnFeed {
  constructor(
    private readonly client: LazadaClient,
    private readonly accessToken: AccessTokenSource,
    private readonly defaults: LazadaListingDefaults,
  ) {}

  // ListingPublisher -------------------------------------------------------

  async publish(listing: ListingDraft): Promise<PublishedListing> {
    checkLazadaListing(listing);
    const token = await this.accessToken();
    const { externalItemId } = listing;
    if (externalItemId === null) {
      const created = await this.create(listing, token);
      const skuIds = new Map(created.sku_list.map((s) => [s.seller_sku, s.sku_id]));
      return publishedIds(listing, created.item_id, skuIds);
    }
    return this.update({ ...listing, externalItemId }, token);
  }

  /**
   * A create whose outcome is unknown (timeout, 5xx, garbled reply, Lazada-side ISP error) may have
   * made the item, so it is not retried blindly: a second item, or a SellerSku clash leaving an item
   * we never stored, would follow. Only a rate limit is known to have done nothing.
   */
  private async create(listing: ListingDraft, token: string): Promise<z.infer<typeof createdSchema>> {
    try {
      const body = await this.client.call('POST', '/product/create', { payload: productPayload(listing, this.defaults) }, token);
      // Inside the try: an unexpected reply to a create also leaves its outcome unknown.
      return parseLazada(createdSchema, body.data, '/product/create');
    } catch (error) {
      if (!(error instanceof LazadaError && error.retryable && !RATE_LIMIT_CODES.has(error.code ?? ''))) throw error;
      throw new LazadaError(`${error.message}; the item may exist: check Lazada for SellerSku ${listing.variations[0]?.sellerSku} before retrying`, false);
    }
  }

  /** Updates the item and its SKUs, then removes the SKUs no longer in the listing (never all of them). */
  private async update(listing: ListingDraft & { externalItemId: string }, token: string): Promise<PublishedListing> {
    const before = await this.itemSkuIds(listing.externalItemId, token);
    await this.client.call('POST', '/product/update', { payload: productPayload(listing, this.defaults, before) }, token);

    const wanted = new Set(listing.variations.map((v) => v.sellerSku));
    const stale = [...before].filter(([sellerSku]) => !wanted.has(sellerSku)).map(([, skuId]) => skuId);
    if (stale.length > 0) {
      await this.client.call('POST', '/product/sku/remove', { payload: removeSkusPayload(listing.externalItemId, stale) }, token);
    }
    const isAllKnown = [...wanted].every((sellerSku) => before.has(sellerSku));
    const after = isAllKnown ? before : await this.itemSkuIds(listing.externalItemId, token);
    return publishedIds(listing, listing.externalItemId, after);
  }

  private async itemSkuIds(itemId: string, token: string): Promise<Map<string, string>> {
    const body = await this.client.call('GET', '/product/item/get', { item_id: itemId }, token);
    const item = parseLazada(itemSchema, body.data, '/product/item/get');
    return new Map(item.skus.map((s) => [s.SellerSku, s.SkuId]));
  }

  async updatePrices(externalItemId: string, prices: PriceUpdate[]): Promise<void> {
    if (prices.length === 0) return;
    checkPrices(prices);
    const token = await this.accessToken();
    for (const payload of pricePayloads(externalItemId, prices)) {
      await this.client.call('POST', '/product/price_quantity/update', { payload }, token);
    }
  }

  // OrderFeed ---------------------------------------------------------------

  verifyPush(rawBody: Buffer, headers: IncomingHttpHeaders): boolean {
    return this.client.verifyPush(rawBody, headers.authorization);
  }

  parsePush(rawBody: Buffer): ParsedPush {
    return parseLazadaPush(rawBody);
  }

  async fetchOrder(externalOrderId: string): Promise<ChannelOrder> {
    const token = await this.accessToken();
    const params = { order_id: externalOrderId };
    const [order, items] = await Promise.all([
      this.client.call('GET', '/order/get', params, token),
      this.client.call('GET', '/order/items/get', params, token),
    ]);
    return toChannelOrder(
      parseLazada(orderSchema, order.data, '/order/get'),
      parseLazada(z.array(orderItemSchema), items.data, '/order/items/get'),
    );
  }

  /**
   * Ids of the orders updated within [since, until], for the poll job that backs up pushes (ADR 0012).
   * A window holding more orders than the offset limit reaches is split in two, recursively.
   */
  async listUpdatedOrders(since: Date, until: Date): Promise<string[]> {
    if (!(since.getTime() <= until.getTime())) throw new LazadaError('listUpdatedOrders needs since <= until', false);
    const token = await this.accessToken();
    return [...new Set(await this.updatedOrderIds(since, until, token))];
  }

  private async updatedOrderIds(since: Date, until: Date, token: string): Promise<string[]> {
    const ids: string[] = [];
    for (let offset = 0; offset <= MAX_ORDERS_OFFSET; offset += ORDERS_PAGE_SIZE) {
      const params = {
        update_after: isoSeconds(since),
        update_before: isoSeconds(until),
        sort_by: 'updated_at',
        sort_direction: 'ASC',
        offset: String(offset),
        limit: String(ORDERS_PAGE_SIZE),
      };
      const body = await this.client.call('GET', '/orders/get', params, token);
      const page = parseLazada(ordersPageSchema, body.data, '/orders/get').orders ?? [];
      ids.push(...page.map((o) => o.order_id));
      if (page.length < ORDERS_PAGE_SIZE) return ids;
    }
    // Both bounds are inclusive, so an order on the midpoint comes back twice; the caller dedupes.
    if (until.getTime() - since.getTime() < MIN_SPLIT_WINDOW_MS) {
      throw new LazadaError(`Over ${MAX_ORDERS_OFFSET + ORDERS_PAGE_SIZE} Lazada orders updated within ${isoSeconds(since)}..${isoSeconds(until)}`, false);
    }
    const middle = new Date(Math.floor((since.getTime() + until.getTime()) / 2));
    const first = await this.updatedOrderIds(since, middle, token);
    return [...first, ...(await this.updatedOrderIds(middle, until, token))];
  }

  /** Lazada's digital-goods delivery (/order/digital/delivered); every item must succeed. */
  async markDelivered(externalOrderId: string, externalLineIds: string[]): Promise<void> {
    if (externalLineIds.length === 0) return;
    const ids = [externalOrderId, ...externalLineIds];
    if (!ids.every((id) => DIGITS.test(id))) throw new LazadaError(`Lazada ids must be numeric: ${ids.join(', ')}`, false);
    // Written by hand so the ids go out as JSON numbers without passing through a double.
    const request = `{"orders":[{"order_id":${externalOrderId},"order_item_list":[${externalLineIds.join(',')}]}]}`;
    const token = await this.accessToken();
    try {
      await this.sendDelivered(externalOrderId, request, token);
    } catch (error) {
      // "Already delivered" counts as success (ADR 0013). Lazada documents no code for it, so ask for
      // the items' status instead of guessing one.
      const isRefusal = error instanceof LazadaError && !error.retryable;
      // A lookup that fails throws its own error, so a timeout here is retried instead of passing as a refusal.
      if (!isRefusal || !(await this.isDelivered(externalOrderId, externalLineIds, token))) throw error;
    }
  }

  private async isDelivered(externalOrderId: string, externalLineIds: string[], token: string): Promise<boolean> {
    const body = await this.client.call('GET', '/order/items/get', { order_id: externalOrderId }, token);
    const items = parseLazada(z.array(orderItemSchema), body.data, '/order/items/get');
    return externalLineIds.every((id) => items.some((item) => item.order_item_id === id && DELIVERED_STATUSES.has(item.status)));
  }

  private async sendDelivered(externalOrderId: string, request: string, token: string): Promise<void> {
    const body = await this.client.call('POST', '/order/digital/delivered', { digitalDeliveryReq: request }, token);

    const result = parseLazada(deliveredSchema, body.result, '/order/digital/delivered');
    if (!result.success) {
      throw new LazadaError(`Lazada could not deliver order ${externalOrderId}: ${result.errorCode} ${result.errorMsg ?? ''}`.trim(), false, result.errorCode ?? undefined);
    }
    const failed = (result.data?.orders ?? []).flatMap((o) => o.order_item_list).filter((item) => item.item_err_code !== '0');
    if (failed.length > 0) {
      const detail = failed.map((item) => `${item.order_item_id}: ${item.item_err_code} ${item.msg ?? ''}`.trim()).join('; ');
      throw new LazadaError(`Lazada could not deliver order ${externalOrderId} items ${detail}`, failed.every((item) => item.retry === true));
    }
  }

  // SettlementFeed ----------------------------------------------------------

  /** The order's finance transactions of the last 179 days; Lazada settles well within that. */
  async fetchSettlement(externalOrderId: string): Promise<ChannelSettlementEntry[]> {
    const token = await this.accessToken();
    const today = Date.now() + MALAYSIA_UTC_OFFSET_MS;
    const window = { start_time: isoDate(today - TRANSACTION_WINDOW_DAYS * DAY_MS), end_time: isoDate(today) };
    const entries: ChannelSettlementEntry[] = [];
    for (let pageNo = 0; pageNo < MAX_TRANSACTION_PAGES; pageNo += 1) {
      const offset = pageNo * TRANSACTION_PAGE_SIZE;
      const params = { trade_order_id: externalOrderId, ...window, offset: String(offset), limit: String(TRANSACTION_PAGE_SIZE) };
      const body = await this.client.call('GET', '/finance/transaction/details/get', params, token);
      const page = parseLazada(z.array(transactionSchema), body.data ?? [], '/finance/transaction/details/get');
      entries.push(...page.map(toSettlementEntry));
      if (page.length < TRANSACTION_PAGE_SIZE) return entries;
    }
    throw new LazadaError(`Lazada order ${externalOrderId} has over ${MAX_TRANSACTION_PAGES * TRANSACTION_PAGE_SIZE} finance transactions`, false);
  }

  // ReturnFeed --------------------------------------------------------------

  async fetchReturn(externalReturnId: string): Promise<ChannelReturn> {
    const token = await this.accessToken();
    const body = await this.client.call('GET', '/order/reverse/return/detail/list', { reverse_order_id: externalReturnId }, token);
    return toChannelReturn(parseLazada(reverseOrderSchema, body.data, '/order/reverse/return/detail/list'));
  }
}

/** The registry entry for CHANNEL_MODE=http: the configured seller's token comes from withShopToken. */
export function lazadaAdapters(env: Env, prisma: PrismaClient): ChannelAdapters {
  const sellerId = env.LAZADA_SELLER_ID;
  if (!sellerId) throw new Error('LAZADA_SELLER_ID is required when CHANNEL_MODE=http');
  const client = new LazadaClient({ appKey: env.LAZADA_APP_KEY, appSecret: env.LAZADA_APP_SECRET });
  const accessToken = () => withShopToken(prisma, 'LAZADA', sellerId, (refreshToken, signal) => client.refreshToken(refreshToken, signal));
  const channel = new LazadaChannel(client, accessToken, LISTING_DEFAULTS.LAZADA);
  return { listings: channel, orders: channel, settlements: channel, returns: channel };
}

function publishedIds(listing: ListingDraft, externalItemId: string, skuIds: Map<string, string>): PublishedListing {
  const skus = listing.variations.map(({ sellerSku }) => {
    const externalSkuId = skuIds.get(sellerSku);
    // The item exists on Lazada by now: name it, so an admin can link or delete it instead of creating a duplicate.
    if (!externalSkuId) throw new LazadaError(`Lazada item ${externalItemId} has no SKU ${sellerSku} after publishing`, false);
    return { sellerSku, externalSkuId };
  });
  return { externalItemId, skus };
}

/** ISO 8601 to the second, the precision of Lazada's order times. */
function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

function isoDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}
