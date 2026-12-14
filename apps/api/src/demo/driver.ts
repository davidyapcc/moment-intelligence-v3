import type { INestApplication } from '@nestjs/common';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { ADMIN_API_KEY_HEADER } from '../auth/admin-api-key.guard.js';
import { CHANNEL_REGISTRY, type ChannelRegistry, type MarketplaceChannel } from '../channels/channel-adapters.js';
import type { StubChannel, StubPush } from '../channels/stub/stub-channel.js';
import { ENV, type Env } from '../config/env.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Channel, EsimStatus, SettlementKind } from '../generated/prisma/enums.js';
import { PricingService } from '../pricing/pricing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PROVIDER_CLIENT } from '../provider/provider-client.js';
import type { StubProviderClient, WebhookBody } from '../provider/stub-provider-client.js';
import { signWebhook } from '../provider/webhook-signature.js';

/** What the demo scenarios drive the running app with: its HTTP routes, and the stubs standing in for the outside world. */

const BUYER = { name: 'Demo Buyer', email: 'demo.buyer@example.com' };
const WAIT_MS = 30_000;
const POLL_MS = 200;

export interface Product {
  productCode: string;
  variationIds: Record<Channel, number>;
  prices: Record<Channel, string>;
}

export interface DemoOrder {
  channel: Channel;
  orderId: number;
  orderNo: string;
}

interface ProfitView {
  entries: { kind: string; label: string | null; source: string; currency: string; amount: string; amountMyr: string; isFinal: boolean }[];
  infoLines: { buyerRefundMyr: string; note: string }[];
  totals: Record<SettlementKind, string>;
  profitMyr: string;
  isFinal: boolean;
}

export interface RefundView {
  id: number;
  orderNo: string;
  externalRefundId: string | null;
  status: string;
  buyerRefundMyr: string;
  items: { id: number; esimId: number; usage: string; costUsd: string; esimStatus: string; flaggedReason: string | null }[];
}

export async function createDemo(app: INestApplication) {
  const prisma = app.get(PrismaService);
  const env = app.get<Env>(ENV);
  const provider = app.get<StubProviderClient>(PROVIDER_CLIENT);
  const registry = app.get<ChannelRegistry>(CHANNEL_REGISTRY);
  const baseUrl = await app.getUrl();
  const run = Date.now().toString(36);
  let orderCount = 0;
  // Pushes a second apart would share a dedupe key, so each gets its own time.
  let pushTime = Math.floor(Date.now() / 1_000);

  const say = (text: string) => console.log(`   ${text}`);
  const step = (title: string) => console.log(`\n=== ${title} ===`);
  const stub = (channel: MarketplaceChannel) => registry[channel]!.orders as StubChannel;

  async function call<T>(method: string, path: string, options: { body?: unknown; raw?: Buffer; headers?: object } = {}) {
    const body = options.raw ? new Uint8Array(options.raw) : options.body !== undefined ? JSON.stringify(options.body) : null;
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...options.headers },
      body,
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path} answered ${response.status}: ${text}`);
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
  }

  const admin = async <T>(method: string, path: string, body?: unknown) =>
    (await call<T>(method, `/admin/${path}`, { body, headers: { [ADMIN_API_KEY_HEADER]: env.ADMIN_API_KEY } })).body;

  /** Waits for the queues to get somewhere; returns what `probe` found. */
  async function until<T>(what: string, probe: () => Promise<T | null | false>): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const found = await probe();
      if (found) return found;
      await sleep(POLL_MS);
    }
    throw new Error(`Gave up waiting for ${what}. Is another API running against this database? Stop it and run again.`);
  }

  /** The destination's 1GB/Day, 7 day pass, with its variation and current price on each channel. */
  async function product(destination: string): Promise<Product> {
    const found = await prisma.providerProduct.findFirst({
      where: { countryGroup: destination, type: 'DAY_PASS', days: 7, dataPerDayMb: 1024, status: 'ACTIVE' },
      orderBy: { id: 'asc' },
      include: { variations: true },
    });
    assert.ok(found?.variations.length === 3, `No listed 1GB/Day 7 day pass for ${destination}: run pnpm db:seed first`);
    const pricing = app.get(PricingService);
    const byChannel = await Promise.all(
      found.variations.map(async ({ id, channel }) => ({ channel, id, price: (await pricing.priceFor(id)).priceMyr })),
    );
    return {
      productCode: found.productCode,
      variationIds: Object.fromEntries(byChannel.map((v) => [v.channel, v.id])) as Record<Channel, number>,
      prices: Object.fromEntries(byChannel.map((v) => [v.channel, v.price])) as Record<Channel, string>,
    };
  }

  const esimsOf = ({ orderId }: DemoOrder) =>
    prisma.esim.findMany({
      where: { orderItem: { orderId } },
      include: { providerPurchases: { orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });

  const waitForStatuses = (order: DemoOrder, statuses: EsimStatus[]) =>
    until(`order ${order.orderNo} to have eSIMs ${statuses.join(', ')}`, async () => {
      const esims = await esimsOf(order);
      return esims.map((esim) => esim.status).join() === statuses.join() && esims;
    });

  /** Until the purchase worker has the provider's orderNo for every eSIM. */
  const waitForPurchases = (order: DemoOrder) =>
    until(`order ${order.orderNo}'s purchases`, async () => {
      const esims = await esimsOf(order);
      return esims.length > 0 && esims.every((esim) => esim.providerPurchases.at(-1)?.orderNo) && esims;
    });

  const providerWebhook = (body: WebhookBody) => call('POST', '/webhooks/provider', { body });

  /** The provider's webhook for one purchase: success, or with a code such as 5044 a failure. */
  const providerResult = (purchaseOrderNo: string, failureCode?: string) =>
    providerWebhook(provider.orderCreatedWebhook(purchaseOrderNo, failureCode));

  /** The provider issues every eSIM being bought, and the app delivers them. */
  async function issue(order: DemoOrder) {
    for (const esim of await waitForPurchases(order)) {
      if (esim.status === 'PURCHASING') await providerResult(esim.providerPurchases.at(-1)!.orderNo!);
    }
    return until(`order ${order.orderNo} to be delivered`, async () => {
      const esims = await esimsOf(order);
      return esims.every((esim) => esim.status === 'DELIVERED' || esim.status === 'REFUNDED') && esims;
    });
  }

  /** The provider reports the eSIM installed on a phone. */
  async function install(iccid: string) {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const data = { eventType: 4, businessType: 'ESIM', data: [{ iccid, state: 'installed', updateTime: now }] };
    const body = { code: '0000', msg: 'success', data, timestamp: now };
    await providerWebhook({ ...body, sign: signWebhook(body, env.PROVIDER_WEBHOOK_SECRET) });
  }

  const orderNo = () => `DEMO-${run}-${++orderCount}`;

  const orderBody = (number: string, lines: [Product, number][]) => ({
    orderNo: number,
    buyer: BUYER,
    items: lines.map(([p, quantity]) => ({ variationId: p.variationIds.WEBSITE, quantity })),
  });

  const storedOrder = (channel: Channel, externalOrderId: string) =>
    prisma.order.findUnique({ where: { channel_externalOrderId: { channel, externalOrderId } } });

  async function placeWebsiteOrder(lines: [Product, number][]): Promise<DemoOrder> {
    const number = orderNo();
    await call('POST', '/orders', { body: orderBody(number, lines) });
    return { channel: 'WEBSITE', orderNo: number, orderId: (await storedOrder('WEBSITE', number))!.id };
  }

  const post = (channel: MarketplaceChannel, { rawBody, headers }: StubPush) =>
    call('POST', `/webhooks/${channel.toLowerCase()}`, { raw: rawBody, headers });

  /** The order push as the platform sends it; `updateTime` repeats an earlier one exactly. */
  async function pushOrder(channel: MarketplaceChannel, externalOrderId: string, updateTime = ++pushTime) {
    await post(channel, stub(channel).orderPush(externalOrderId, updateTime));
    return updateTime;
  }

  /** A paid order on a marketplace, at our current price for that channel, announced by push. */
  async function placeMarketplaceOrder(channel: MarketplaceChannel, lines: [Product, number][]) {
    const placed = stub(channel).addOrder({
      lines: lines.map(([p, quantity]) => ({ sellerSku: p.productCode, quantity, unitPriceMyr: p.prices[channel] })),
    });
    const updateTime = await pushOrder(channel, placed.externalOrderId);
    const { id } = await until(`${channel} order to be stored`, () => storedOrder(channel, placed.externalOrderId));
    const order: DemoOrder = { channel, orderId: id, orderNo: placed.externalOrderId };
    return { order, updateTime, lineIds: placed.lines.map((line) => line.externalLineIds) };
  }

  const pushReturn = (channel: MarketplaceChannel, externalReturnId: string) =>
    post(channel, stub(channel).returnPush(externalReturnId, ++pushTime));

  const refundsOf = async (order: DemoOrder) =>
    (await admin<RefundView[]>('GET', 'refunds')).filter((refund) => refund.orderNo === order.orderNo);

  const recordCredit = (itemId: number, creditUsd: string) => admin('PUT', `refund-items/${itemId}/provider-credit`, { creditUsd });

  /** The website buyer asks, the admin approves; `buyerRefundMyr` lowers it for a used eSIM. */
  async function refundWebsite(order: DemoOrder, esimIds: number[], buyerRefundMyr?: string) {
    const { body } = await call<{ refundId: number }>('POST', `/orders/${order.orderNo}/refunds`, {
      body: { email: BUYER.email, esimIds },
    });
    return admin<RefundView>('POST', `refunds/${body.refundId}/approve`, { buyerRefundMyr });
  }

  async function printProfit(order: DemoOrder) {
    const profit = await admin<ProfitView>('GET', `orders/${order.orderId}/profit`);
    say(`GET /admin/orders/${order.orderId}/profit (${order.channel} ${order.orderNo})`);
    console.table(
      profit.entries.map(({ kind, label, source, currency, amount, amountMyr, isFinal }) => ({
        kind,
        label,
        source,
        currency,
        amount,
        MYR: amountMyr,
        final: isFinal,
      })),
    );
    for (const line of profit.infoLines) say(`Buyer got back MYR ${line.buyerRefundMyr} (${line.note}, not subtracted again)`);
    say(`Profit: MYR ${profit.profitMyr}${profit.isFinal ? ' (final)' : ' (not final yet)'}`);
    return profit;
  }

  return {
    prisma,
    say,
    step,
    stub,
    call,
    admin,
    until,
    product,
    buyer: BUYER,
    esimsOf,
    waitForStatuses,
    waitForPurchases,
    providerResult,
    providerWebhook,
    providerCreatedWebhook: (purchaseOrderNo: string) => provider.orderCreatedWebhook(purchaseOrderNo),
    issue,
    install,
    orderBody,
    placeWebsiteOrder,
    placeMarketplaceOrder,
    pushOrder,
    pushReturn,
    refundsOf,
    recordCredit,
    refundWebsite,
    printProfit,
    half: (myr: string) => new Prisma.Decimal(myr).dividedBy(2).toFixed(2),
  };
}

export type Demo = Awaited<ReturnType<typeof createDemo>>;
