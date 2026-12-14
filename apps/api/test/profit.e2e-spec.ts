import { getQueueToken } from '@nestjs/bullmq';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import { CHANNEL_REGISTRY, type MarketplaceChannel } from '../src/channels/channel-adapters.js';
import { StubChannel, stubAdapters } from '../src/channels/stub/stub-channel.js';
import type { Channel } from '../src/generated/prisma/enums.js';
import { MarketplaceOrders } from '../src/orders/marketplace-orders.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SettlementSync, SYNC_JOB } from '../src/profit/settlement-sync.js';
import { PROVIDER_CLIENT } from '../src/provider/provider-client.js';
import { StubProviderClient, type WebhookBody } from '../src/provider/stub-provider-client.js';
import { OutboxRelay } from '../src/queue/outbox-relay.js';
import { DELIVERIES_QUEUE, ORDERS_QUEUE, PURCHASES_QUEUE, SETTLEMENTS_QUEUE } from '../src/queue/outbox.js';
import { MarketplaceReturns } from '../src/refunds/marketplace-returns.js';

const BUYER_EMAIL = 'aina@example.com';
const MARKETPLACES = ['SHOPEE', 'LAZADA'] as const;
const SOURCE = { SHOPEE: 'SHOPEE_ESCROW', LAZADA: 'LAZADA_FINANCE' } as const;
const DAY_MS = 24 * 60 * 60 * 1_000;

const provider = new StubProviderClient(process.env.PROVIDER_WEBHOOK_SECRET!);
const stubs: Record<MarketplaceChannel, StubChannel> = {
  SHOPEE: new StubChannel('SHOPEE', 'shopee-secret'),
  LAZADA: new StubChannel('LAZADA', 'lazada-secret'),
};
const variationIds = new Map<Channel, number>();

let app: INestApplication<App>;
let prisma: PrismaService;
let relay: OutboxRelay;
let sync: SettlementSync;
let queues: Queue[];
let adminKey: string;
let orderCount = 0;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PROVIDER_CLIENT)
    .useValue(provider)
    .overrideProvider(CHANNEL_REGISTRY)
    .useValue({ SHOPEE: stubAdapters(stubs.SHOPEE), LAZADA: stubAdapters(stubs.LAZADA) })
    .compile();
  app = moduleRef.createNestApplication({ rawBody: true });
  await app.init();
  prisma = app.get(PrismaService);
  relay = app.get(OutboxRelay);
  sync = app.get(SettlementSync);
  queues = [ORDERS_QUEUE, PURCHASES_QUEUE, DELIVERIES_QUEUE, SETTLEMENTS_QUEUE].map((name) => app.get<Queue>(getQueueToken(name)));
  adminKey = process.env.ADMIN_API_KEY!;
  // The tests relay and sync by hand, so nothing happens between two assertions.
  relay.onApplicationShutdown();
  await queues[0]!.removeJobScheduler('poll-orders');
  await app.get<Queue>(getQueueToken(SETTLEMENTS_QUEUE)).removeJobScheduler(SYNC_JOB);
  await seedCatalogue();
});

beforeEach(async () => {
  await Promise.all(queues.map((queue) => queue.obliterate({ force: true })));
  await prisma.outboxMessage.deleteMany();
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
});

// One product at netPriceUsd 2.00, so it sells at 12.00 on the website (x 1.5 x 4) and costs 8.00 MYR.
async function seedCatalogue(): Promise<void> {
  const product = await prisma.providerProduct.create({
    data: { productCode: 'P-1', name: 'P-1', type: 'DAY_PASS', countryGroup: 'CN', dataPerDayMb: 1024, days: 7, netPriceUsd: '2.00', lastSyncedAt: new Date() },
  });
  for (const channel of ['WEBSITE', 'SHOPEE', 'LAZADA'] as const) {
    const listing = await prisma.listing.create({ data: { channel, title: channel, tierNames: ['Data'] } });
    const variation = await prisma.variation.create({
      data: { listingId: listing.id, channel, providerProductId: product.id, tierValues: ['1GB/Day'] },
    });
    variationIds.set(channel, variation.id);
  }
}

async function drain(): Promise<void> {
  while ((await relay.relayBatch()) > 0) {
    await vi.waitFor(
      async () => {
        for (const queue of queues) {
          expect(await queue.getJobCounts('wait', 'active', 'delayed', 'prioritized')).toEqual({ wait: 0, active: 0, delayed: 0, prioritized: 0 });
        }
      },
      { timeout: 15_000, interval: 25 },
    );
  }
}

// ---------------------------------------------------------------------------
// Orders, eSIMs, refunds
// ---------------------------------------------------------------------------

function orderOf(channel: Channel, externalOrderId: string) {
  return prisma.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel, externalOrderId } } });
}

function esimsOf(channel: Channel, externalOrderId: string) {
  return prisma.esim.findMany({
    where: { orderItem: { order: { channel, externalOrderId } } },
    include: { providerPurchases: { orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
  });
}

async function entriesOf(channel: Channel, externalOrderId: string) {
  const entries = await prisma.settlementEntry.findMany({ where: { order: { channel, externalOrderId } }, orderBy: { id: 'asc' } });
  return entries.map(({ kind, label, amount, currency, source, isFinal, esimId }) => ({
    kind,
    label,
    amount: amount.toFixed(2),
    currency,
    source,
    isFinal,
    esimId,
  }));
}

const costsOf = async (channel: Channel, externalOrderId: string) =>
  (await entriesOf(channel, externalOrderId)).filter((entry) => entry.kind === 'ESIM_COST');

function postOrder(orderNo: string, quantity: number) {
  return request(app.getHttpServer())
    .post('/orders')
    .send({ orderNo, buyer: { name: 'Aina', email: BUYER_EMAIL }, items: [{ variationId: variationIds.get('WEBSITE'), quantity }] });
}

/** Places a website order without running its purchases. */
async function placeOrder(quantity = 1) {
  const orderNo = `W-${++orderCount}`;
  await postOrder(orderNo, quantity).expect(201);
  const { id: orderId } = await orderOf('WEBSITE', orderNo);
  return { orderNo, orderId, ids: (await esimsOf('WEBSITE', orderNo)).map((esim) => esim.id) };
}

async function providerWebhook(body: WebhookBody): Promise<void> {
  await request(app.getHttpServer()).post('/webhooks/provider').send(body).expect(200);
}

/** The provider issues every eSIM bought so far; they are delivered. */
async function issue(channel: Channel, externalOrderId: string): Promise<void> {
  await drain();
  for (const esim of await esimsOf(channel, externalOrderId)) {
    await providerWebhook(provider.orderCreatedWebhook(esim.providerPurchases.at(-1)!.orderNo!));
  }
  await drain();
}

async function deliveredOrder(quantity = 1) {
  const order = await placeOrder(quantity);
  await issue('WEBSITE', order.orderNo);
  return order;
}

/** A paid marketplace order at 15.00 MYR a unit, stored but with nothing bought yet. */
async function storedMarketplaceOrder(channel: MarketplaceChannel, quantity = 1) {
  const { externalOrderId } = stubs[channel].addOrder({ lines: [{ sellerSku: 'P-1', quantity, unitPriceMyr: '15.00' }] });
  await app.get(MarketplaceOrders).sync(channel, externalOrderId);
  const { id: orderId } = await orderOf(channel, externalOrderId);
  return { externalOrderId, orderId };
}

async function marketplaceOrder(channel: MarketplaceChannel, quantity = 1) {
  const order = await storedMarketplaceOrder(channel, quantity);
  await issue(channel, order.externalOrderId);
  return { ...order, ids: (await esimsOf(channel, order.externalOrderId)).map((esim) => esim.id) };
}

async function complete(channel: MarketplaceChannel, externalOrderId: string): Promise<void> {
  stubs[channel].setOrderState(externalOrderId, 'COMPLETED');
  await app.get(MarketplaceOrders).sync(channel, externalOrderId);
}

function admin(method: 'get' | 'post' | 'put', path: string) {
  return request(app.getHttpServer())[method](`/admin/${path}`).set(ADMIN_API_KEY_HEADER, adminKey);
}

const syncOrder = (orderId: number) => admin('post', `orders/${orderId}/settlement/sync`);
const recordCredit = (itemId: number, creditUsd: string) => admin('put', `refund-items/${itemId}/provider-credit`).send({ creditUsd });

async function requestRefund(orderNo: string, esimIds: number[]): Promise<number> {
  const response = await request(app.getHttpServer()).post(`/orders/${orderNo}/refunds`).send({ email: BUYER_EMAIL, esimIds }).expect(201);
  return response.body.refundId as number;
}

async function approvedRefund(orderNo: string, esimIds: number[], buyerRefundMyr?: string) {
  const refundId = await requestRefund(orderNo, esimIds);
  const response = await admin('post', `refunds/${refundId}/approve`).send({ buyerRefundMyr }).expect(200);
  return response.body as { id: number; items: { id: number; esimId: number }[] };
}

/** An approved return of some units, as the platform reports it. */
async function marketplaceReturn(channel: MarketplaceChannel, externalOrderId: string, quantity: number, state: 'REQUESTED' | 'APPROVED') {
  const { externalReturnId } = stubs[channel].addReturn(externalOrderId, { state, lines: [{ sellerSku: 'P-1', quantity }] });
  await app.get(MarketplaceReturns).sync(channel, externalReturnId);
  return prisma.refund.findUniqueOrThrow({
    where: { channel_externalRefundId: { channel, externalRefundId: externalReturnId } },
    include: { items: { orderBy: { esimId: 'asc' } } },
  });
}

async function profitOf(orderId: number) {
  const response = await admin('get', `orders/${orderId}/profit`).expect(200);
  return response.body;
}

// ---------------------------------------------------------------------------
// Channel income written by intake
// ---------------------------------------------------------------------------

describe('channel income at intake', () => {
  it('records the website order total as final income, once', async () => {
    const { orderNo } = await placeOrder(2);
    await postOrder(orderNo, 2).expect(200);

    expect(await entriesOf('WEBSITE', orderNo)).toEqual([
      { kind: 'CHANNEL_INCOME', label: 'Website payment', amount: '24.00', currency: 'MYR', source: 'WEBSITE_PAYMENT', isFinal: true, esimId: null },
    ]);
  });

  it.each(MARKETPLACES)('records the %s order total as an estimate, once', async (channel) => {
    const { externalOrderId } = await storedMarketplaceOrder(channel, 2);
    await app.get(MarketplaceOrders).sync(channel, externalOrderId);

    expect(await entriesOf(channel, externalOrderId)).toEqual([
      { kind: 'CHANNEL_INCOME', label: 'Order total (estimate)', amount: '30.00', currency: 'MYR', source: SOURCE[channel], isFinal: false, esimId: null },
    ]);
  });

  it('records nothing for an order until it is paid', async () => {
    const order = stubs.SHOPEE.addOrder({ state: 'AWAITING_PAYMENT', lines: [{ sellerSku: 'P-1', quantity: 1, unitPriceMyr: '15.00' }] });
    await app.get(MarketplaceOrders).sync('SHOPEE', order.externalOrderId);
    expect(await entriesOf('SHOPEE', order.externalOrderId)).toEqual([]);
    const { id } = await orderOf('SHOPEE', order.externalOrderId);
    expect(await profitOf(id)).toMatchObject({ entries: [], profitMyr: '0.00', isFinal: false });

    stubs.SHOPEE.setOrderState(order.externalOrderId, 'READY');
    await app.get(MarketplaceOrders).sync('SHOPEE', order.externalOrderId);

    expect(await entriesOf('SHOPEE', order.externalOrderId)).toMatchObject([{ kind: 'CHANNEL_INCOME', amount: '15.00' }]);
  });
});

// ---------------------------------------------------------------------------
// eSIM cost written by the provider webhook
// ---------------------------------------------------------------------------

describe('eSIM cost', () => {
  const cost = (esimId: number) => ({
    kind: 'ESIM_COST',
    label: 'Provider net price',
    amount: '-2.00',
    currency: 'USD',
    source: 'PROVIDER_NET_PRICE',
    isFinal: true,
    esimId,
  });

  it('is written once when a purchase is issued', async () => {
    const { orderNo, ids } = await deliveredOrder(2);
    const [first] = await esimsOf('WEBSITE', orderNo);
    await providerWebhook(provider.orderCreatedWebhook(first!.providerPurchases[0]!.orderNo!));

    expect(await costsOf('WEBSITE', orderNo)).toEqual(ids.map(cost));
  });

  it('is not written for a unit the provider could not issue', async () => {
    const { orderNo, ids } = await placeOrder(2);
    await drain();
    const [first, second] = await esimsOf('WEBSITE', orderNo);
    await providerWebhook(provider.orderCreatedWebhook(first!.providerPurchases[0]!.orderNo!));
    await providerWebhook(provider.orderCreatedWebhook(second!.providerPurchases[0]!.orderNo!, '5044'));

    expect(await costsOf('WEBSITE', orderNo)).toEqual([cost(ids[0]!)]);
  });

  it('is written for a success that arrives after the refund, and never for an eSIM not bought', async () => {
    const late = await placeOrder();
    await drain();
    await approvedRefund(late.orderNo, late.ids);
    const [esim] = await esimsOf('WEBSITE', late.orderNo);
    await providerWebhook(provider.orderCreatedWebhook(esim!.providerPurchases[0]!.orderNo!));

    const neverBought = await placeOrder();
    await approvedRefund(neverBought.orderNo, neverBought.ids);
    await drain();

    expect(await costsOf('WEBSITE', late.orderNo)).toEqual([cost(late.ids[0]!)]);
    expect(await costsOf('WEBSITE', neverBought.orderNo)).toEqual([]);
  });

  it('counts one cost for an eSIM bought twice after a retry', async () => {
    const { orderNo, ids } = await placeOrder();
    await drain();
    const [esim] = await esimsOf('WEBSITE', orderNo);
    const firstOrderNo = esim!.providerPurchases[0]!.orderNo!;
    await providerWebhook(provider.orderCreatedWebhook(firstOrderNo, '5044'));
    await admin('post', `esims/${esim!.id}/retry`).expect(202);
    await drain();
    const [, retry] = (await esimsOf('WEBSITE', orderNo))[0]!.providerPurchases;

    // A different body, so it is not taken for a repeat of the failure's dedupe key.
    await prisma.inboundEvent.deleteMany();
    await providerWebhook(provider.orderCreatedWebhook(firstOrderNo));
    await providerWebhook(provider.orderCreatedWebhook(retry!.orderNo!));

    expect(await costsOf('WEBSITE', orderNo)).toEqual([cost(ids[0]!)]);
    expect((await esimsOf('WEBSITE', orderNo))[0]!.providerPurchases.every((purchase) => purchase.iccid)).toBe(true);
  });

  it('is backfilled once for eSIMs issued before costs were recorded', async () => {
    const bought = await deliveredOrder(2);
    const neverBought = await placeOrder();
    await prisma.settlementEntry.deleteMany({ where: { kind: 'ESIM_COST' } });
    const sql = readFileSync('prisma/migrations/20261214130100_backfill_esim_cost/migration.sql', 'utf8');

    await prisma.$executeRawUnsafe(sql);
    await prisma.$executeRawUnsafe(sql);

    expect(await costsOf('WEBSITE', bought.orderNo)).toEqual(bought.ids.map(cost));
    expect(await costsOf('WEBSITE', neverBought.orderNo)).toEqual([]);
  });

  it('comes with a backfill of the income of paid orders stored before it was recorded, once', async () => {
    const website = await placeOrder(2);
    const shopee = await storedMarketplaceOrder('SHOPEE');
    const cancelled = await storedMarketplaceOrder('LAZADA');
    stubs.LAZADA.setOrderState(cancelled.externalOrderId, 'CANCELLED');
    await app.get(MarketplaceOrders).sync('LAZADA', cancelled.externalOrderId);
    const unpaid = stubs.SHOPEE.addOrder({ state: 'AWAITING_PAYMENT', lines: [{ sellerSku: 'P-1', quantity: 1, unitPriceMyr: '15.00' }] });
    await app.get(MarketplaceOrders).sync('SHOPEE', unpaid.externalOrderId);
    await prisma.settlementEntry.deleteMany({ where: { kind: 'CHANNEL_INCOME' } });
    const sql = readFileSync('prisma/migrations/20261214130200_backfill_channel_income/migration.sql', 'utf8');

    await prisma.$executeRawUnsafe(sql);
    await prisma.$executeRawUnsafe(sql);

    const income = { kind: 'CHANNEL_INCOME', currency: 'MYR', esimId: null };
    expect(await entriesOf('WEBSITE', website.orderNo)).toEqual([
      { ...income, label: 'Website payment', amount: '24.00', source: 'WEBSITE_PAYMENT', isFinal: true },
    ]);
    expect(await entriesOf('SHOPEE', shopee.externalOrderId)).toEqual([
      { ...income, label: 'Order total (estimate)', amount: '15.00', source: 'SHOPEE_ESCROW', isFinal: false },
    ]);
    expect(await entriesOf('LAZADA', cancelled.externalOrderId)).toEqual([]);
    expect(await entriesOf('SHOPEE', unpaid.externalOrderId)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Settlement sync
// ---------------------------------------------------------------------------

describe('settlement sync', () => {
  const channelEntries = async (channel: MarketplaceChannel, externalOrderId: string) =>
    (await entriesOf(channel, externalOrderId)).filter((entry) => entry.source === SOURCE[channel]);

  it('replaces the estimate with what the adapter returns and leaves the costs', async () => {
    const { externalOrderId } = await marketplaceOrder('SHOPEE', 2);
    await complete('SHOPEE', externalOrderId);
    stubs.SHOPEE.setSettlement(externalOrderId, { isFinal: false });

    await sync.syncDue();
    await sync.syncDue();

    const entries = await channelEntries('SHOPEE', externalOrderId);
    expect(entries.map(({ kind, label, amount, isFinal }) => ({ kind, label, amount, isFinal }))).toEqual([
      { kind: 'CHANNEL_INCOME', label: 'Order income', amount: '30.00', isFinal: false },
      { kind: 'FEE', label: 'Commission fee', amount: '-2.40', isFinal: false },
      { kind: 'FEE', label: 'Service fee', amount: '-1.20', isFinal: false },
      { kind: 'FEE', label: 'Transaction fee', amount: '-0.90', isFinal: false },
    ]);
    expect(entries.every((entry) => entry.currency === 'MYR' && entry.esimId === null)).toBe(true);
    expect(await costsOf('SHOPEE', externalOrderId)).toHaveLength(2);
  });

  it('keeps the estimate while the platform has nothing', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('LAZADA');

    await syncOrder(orderId).expect(200);

    expect(await channelEntries('LAZADA', externalOrderId)).toMatchObject([{ label: 'Order total (estimate)', amount: '15.00', isFinal: false }]);
  });

  const cancel = async (channel: MarketplaceChannel, externalOrderId: string) => {
    stubs[channel].setOrderState(externalOrderId, 'CANCELLED');
    await app.get(MarketplaceOrders).sync(channel, externalOrderId);
  };

  it.each(MARKETPLACES)('drops the estimate when %s cancels the order, and keeps the cost', async (channel) => {
    const { externalOrderId } = await marketplaceOrder(channel);

    await cancel(channel, externalOrderId);

    expect(await channelEntries(channel, externalOrderId)).toEqual([]);
    expect(await costsOf(channel, externalOrderId)).toHaveLength(1);
  });

  it('drops the platform figures of a cancelled order too, unless they are final', async () => {
    const unsettled = await storedMarketplaceOrder('LAZADA');
    const settled = await storedMarketplaceOrder('LAZADA');
    stubs.LAZADA.setSettlement(unsettled.externalOrderId, { isFinal: false });
    stubs.LAZADA.setSettlement(settled.externalOrderId, { isFinal: true });
    await syncOrder(unsettled.orderId).expect(200);
    await syncOrder(settled.orderId).expect(200);

    await cancel('LAZADA', unsettled.externalOrderId);
    await cancel('LAZADA', settled.externalOrderId);

    expect(await channelEntries('LAZADA', unsettled.externalOrderId)).toEqual([]);
    expect(await channelEntries('LAZADA', settled.externalOrderId)).toHaveLength(3);

    // What the platform reports after the cancellation outlives the next sighting of it.
    await syncOrder(unsettled.orderId).expect(200);
    await app.get(MarketplaceOrders).sync('LAZADA', unsettled.externalOrderId);

    expect(await channelEntries('LAZADA', unsettled.externalOrderId)).toHaveLength(3);
  });

  it('asks Shopee only about completed orders, and Lazada about any', async () => {
    const shopee = await storedMarketplaceOrder('SHOPEE');
    const lazada = await storedMarketplaceOrder('LAZADA');
    const fromShopee = vi.spyOn(stubs.SHOPEE, 'fetchSettlement');
    const fromLazada = vi.spyOn(stubs.LAZADA, 'fetchSettlement');

    await sync.syncDue();
    const skipped = await syncOrder(shopee.orderId).expect(200);

    expect(skipped.body).toMatchObject({ result: 'NOT_COMPLETED' });
    expect(fromShopee).not.toHaveBeenCalledWith(shopee.externalOrderId);
    expect(fromLazada).toHaveBeenCalledWith(lazada.externalOrderId);
  });

  it('does not ask again once every figure is final', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('LAZADA');
    stubs.LAZADA.setSettlement(externalOrderId, { isFinal: true });
    const first = await syncOrder(orderId).expect(200);
    const fetch = vi.spyOn(stubs.LAZADA, 'fetchSettlement');

    await sync.syncDue();
    const again = await syncOrder(orderId).expect(200);

    expect(first.body).toMatchObject({ result: 'UPDATED' });
    expect(again.body).toMatchObject({ result: 'ALREADY_FINAL' });
    expect(fetch).not.toHaveBeenCalledWith(externalOrderId);
  });

  it('leaves orders placed over 90 days ago to the admin sync', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('LAZADA');
    await prisma.order.update({ where: { id: orderId }, data: { placedAt: new Date(Date.now() - 91 * DAY_MS) } });
    stubs.LAZADA.setSettlement(externalOrderId, { isFinal: false });
    const fetch = vi.spyOn(stubs.LAZADA, 'fetchSettlement');

    await sync.syncDue();
    expect(fetch).not.toHaveBeenCalledWith(externalOrderId);
    await syncOrder(orderId).expect(200);

    expect(await channelEntries('LAZADA', externalOrderId)).toHaveLength(3);
  });

  it('carries on past an order the platform fails on, and tells the admin', async () => {
    const failing = await storedMarketplaceOrder('LAZADA');
    const working = await storedMarketplaceOrder('LAZADA');
    stubs.LAZADA.setSettlement(working.externalOrderId, { isFinal: true });
    const original = stubs.LAZADA.fetchSettlement.bind(stubs.LAZADA);
    vi.spyOn(stubs.LAZADA, 'fetchSettlement').mockImplementation(async (id) => {
      if (id === failing.externalOrderId) throw new Error('Lazada is down');
      return original(id);
    });

    await sync.syncDue();
    await syncOrder(failing.orderId).expect(502);

    expect(await channelEntries('LAZADA', working.externalOrderId)).toHaveLength(3);
    expect(await channelEntries('LAZADA', failing.externalOrderId)).toMatchObject([{ label: 'Order total (estimate)' }]);
  });

  it('counts the figures once when two syncs run at once', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('LAZADA');
    stubs.LAZADA.setSettlement(externalOrderId, { isFinal: false });

    await Promise.all([syncOrder(orderId).expect(200), syncOrder(orderId).expect(200), syncOrder(orderId).expect(200)]);

    expect(await channelEntries('LAZADA', externalOrderId)).toHaveLength(3);
  });

  it('does not let a slower sync put estimates back over final figures', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('LAZADA');
    const estimate = stubs.LAZADA.setSettlement(externalOrderId, { isFinal: false });
    const final = stubs.LAZADA.setSettlement(externalOrderId, { isFinal: true });
    let answerSlowFetch!: () => void;
    const slowFetch = new Promise<void>((resolve) => (answerSlowFetch = resolve));
    const fetch = vi
      .spyOn(stubs.LAZADA, 'fetchSettlement')
      .mockImplementationOnce(async () => {
        await slowFetch;
        return estimate;
      })
      .mockResolvedValueOnce(final);

    const slow = sync.sync(orderId);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await sync.sync(orderId);
    answerSlowFetch();

    expect(await slow).toBe('ALREADY_FINAL');
    expect((await channelEntries('LAZADA', externalOrderId)).every((entry) => entry.isFinal)).toBe(true);
  });

  it.each(MARKETPLACES)('fetches %s figures once more when a refund is approved, final or not', async (channel) => {
    const { externalOrderId, orderId } = await marketplaceOrder(channel, 2);
    await complete(channel, externalOrderId);
    stubs[channel].setSettlement(externalOrderId, { isFinal: true });
    await syncOrder(orderId).expect(200);
    const netted = { kind: 'CHANNEL_INCOME' as const, amountMyr: '15.00', label: 'Net of the refund', isFinal: true };
    stubs[channel].setSettlement(externalOrderId, { entries: [netted] });

    const { externalRefundId } = await marketplaceReturn(channel, externalOrderId, 1, 'REQUESTED');
    await drain();
    expect(await channelEntries(channel, externalOrderId)).not.toMatchObject([{ label: netted.label }]);
    stubs[channel].setReturnState(externalRefundId!, 'APPROVED');
    await app.get(MarketplaceReturns).sync(channel, externalRefundId!);
    await drain();

    expect(await channelEntries(channel, externalOrderId)).toMatchObject([{ label: netted.label, amount: '15.00' }]);
  });

  it('keeps the estimate of a Lazada order too old for the adapter to read in full', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('LAZADA');
    await prisma.order.update({ where: { id: orderId }, data: { placedAt: new Date(Date.now() - 180 * DAY_MS) } });
    // What is left inside the window: a late fee alone.
    stubs.LAZADA.setSettlement(externalOrderId, { entries: [{ kind: 'FEE', amountMyr: '-0.30', label: 'Late fee', isFinal: true }] });

    const response = await syncOrder(orderId).expect(200);

    expect(response.body).toMatchObject({ result: 'TOO_OLD' });
    expect(await channelEntries('LAZADA', externalOrderId)).toMatchObject([{ label: 'Order total (estimate)', amount: '15.00' }]);
  });

  it('does not refetch a Lazada order older than its transaction window after a refund', async () => {
    const { externalOrderId, orderId } = await marketplaceOrder('LAZADA');
    stubs.LAZADA.setSettlement(externalOrderId, { isFinal: true });
    await syncOrder(orderId).expect(200);
    await prisma.order.update({ where: { id: orderId }, data: { placedAt: new Date(Date.now() - 180 * DAY_MS) } });
    // What is left inside the window: the reversal alone.
    stubs.LAZADA.setSettlement(externalOrderId, { entries: [{ kind: 'BUYER_REFUND', amountMyr: '-15.00', label: 'Reversal', isFinal: true }] });

    await marketplaceReturn('LAZADA', externalOrderId, 1, 'APPROVED');
    await drain();

    expect(await channelEntries('LAZADA', externalOrderId)).toHaveLength(3);
  });

  it('drops a slower answer once a post-refund sync has stored newer figures', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('LAZADA');
    const paid = stubs.LAZADA.setSettlement(externalOrderId, { isFinal: true });
    let answerSlowFetch!: () => void;
    const slowFetch = new Promise<void>((resolve) => (answerSlowFetch = resolve));
    const fetch = vi
      .spyOn(stubs.LAZADA, 'fetchSettlement')
      .mockImplementationOnce(async () => {
        await slowFetch;
        return paid;
      })
      .mockResolvedValueOnce([{ kind: 'CHANNEL_INCOME', amountMyr: '0.00', label: 'Reversed', isFinal: false }]);

    const slow = sync.sync(orderId);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await sync.syncAfterRefund({ orderId });
    answerSlowFetch();
    await slow;

    expect(await channelEntries('LAZADA', externalOrderId)).toMatchObject([{ label: 'Reversed' }]);
  });

  it('refuses a website order, an unknown order, a bad id and a missing key', async () => {
    const { orderId } = await placeOrder();

    await syncOrder(orderId).expect(409);
    await syncOrder(999_999).expect(404);
    await admin('post', 'orders/abc/settlement/sync').expect(400);
    await request(app.getHttpServer()).post(`/admin/orders/${orderId}/settlement/sync`).expect(401);
  });
});

// ---------------------------------------------------------------------------
// Profit
// ---------------------------------------------------------------------------

describe('GET /admin/orders/:id/profit', () => {
  it('explains a plain order line by line', async () => {
    const { orderNo, orderId, ids } = await deliveredOrder();

    expect(await profitOf(orderId)).toEqual({
      orderId,
      channel: 'WEBSITE',
      orderNo,
      placedAt: expect.any(String),
      fxRateUsdMyr: '4',
      entries: [
        { kind: 'CHANNEL_INCOME', label: 'Website payment', source: 'WEBSITE_PAYMENT', currency: 'MYR', amount: '12.00', amountMyr: '12.00', isFinal: true, esimId: null },
        { kind: 'ESIM_COST', label: 'Provider net price', source: 'PROVIDER_NET_PRICE', currency: 'USD', amount: '-2.00', amountMyr: '-8.00', isFinal: true, esimId: ids[0] },
      ],
      infoLines: [],
      totals: { CHANNEL_INCOME: '12.00', ESIM_COST: '-8.00', BUYER_REFUND: '0.00', PROVIDER_CREDIT: '0.00', FEE: '0.00' },
      profitMyr: '4.00',
      isFinal: true,
    });
  });

  it('takes a partial refund off, and is not final until the credit is recorded', async () => {
    const { orderId, orderNo, ids } = await deliveredOrder(2);
    const refund = await approvedRefund(orderNo, [ids[0]!]);
    const awaiting = await profitOf(orderId);
    await recordCredit(refund.items[0]!.id, '2.00').expect(200);

    const profit = await profitOf(orderId);

    // 24.00 - 2 x 8.00 cost - 12.00 refund, then + 8.00 credit.
    expect(awaiting).toMatchObject({ profitMyr: '-4.00', isFinal: false });
    expect(profit).toMatchObject({ profitMyr: '4.00', isFinal: true });
    expect(profit.totals).toMatchObject({ BUYER_REFUND: '-12.00', PROVIDER_CREDIT: '8.00' });
    expect(profit.entries.map((entry: { label: string }) => entry.label)).toEqual(
      expect.arrayContaining(['Buyer refund', 'Provider credit']),
    );
  });

  it('keeps the cost of an eSIM refunded after use with a credit of 0', async () => {
    const { orderId, orderNo, ids } = await deliveredOrder();
    const refund = await approvedRefund(orderNo, ids, '5.00');
    await recordCredit(refund.items[0]!.id, '0').expect(200);

    // 12.00 - 8.00 cost - 5.00 refund + 0 credit.
    expect(await profitOf(orderId)).toMatchObject({ profitMyr: '-1.00', isFinal: true });
  });

  it('charges nothing for a failed unit', async () => {
    const { orderNo, orderId } = await placeOrder(2);
    await drain();
    const [first, second] = await esimsOf('WEBSITE', orderNo);
    await providerWebhook(provider.orderCreatedWebhook(first!.providerPurchases[0]!.orderNo!));
    await providerWebhook(provider.orderCreatedWebhook(second!.providerPurchases[0]!.orderNo!, '5044'));

    expect(await profitOf(orderId)).toMatchObject({ profitMyr: '16.00', totals: { ESIM_COST: '-8.00' } });
  });

  it('is not final on the website while an eSIM is still to be bought or has failed', async () => {
    const { orderNo, orderId } = await placeOrder(2);
    const unbought = await profitOf(orderId);
    await drain();
    const [first, second] = await esimsOf('WEBSITE', orderNo);
    await providerWebhook(provider.orderCreatedWebhook(first!.providerPurchases[0]!.orderNo!));
    const buying = await profitOf(orderId);
    await providerWebhook(provider.orderCreatedWebhook(second!.providerPurchases[0]!.orderNo!, '5044'));
    const failed = await profitOf(orderId);
    await approvedRefund(orderNo, [second!.id]);

    expect([unbought.isFinal, buying.isFinal, failed.isFinal]).toEqual([false, false, false]);
    expect((await profitOf(orderId)).isFinal).toBe(true);
  });

  it('is final for a cancelled order that bought nothing, and points at no escrow', async () => {
    const { externalOrderId, orderId } = await storedMarketplaceOrder('SHOPEE');
    await drain();
    const [esim] = await esimsOf('SHOPEE', externalOrderId);
    await providerWebhook(provider.orderCreatedWebhook(esim!.providerPurchases[0]!.orderNo!, '5044'));
    stubs.SHOPEE.setOrderState(externalOrderId, 'CANCELLED');
    await app.get(MarketplaceOrders).sync('SHOPEE', externalOrderId);

    const profit = await profitOf(orderId);

    expect(profit).toMatchObject({ entries: [], profitMyr: '0.00', isFinal: true });
    expect(profit.infoLines).toMatchObject([{ buyerRefundMyr: '15.00', note: 'No Shopee escrow for this order' }]);
  });

  it('counts a refund netted in Shopee escrow once', async () => {
    const { externalOrderId, orderId } = await marketplaceOrder('SHOPEE', 2);
    const refund = await marketplaceReturn('SHOPEE', externalOrderId, 1, 'APPROVED');
    await recordCredit(refund.items[0]!.id, '2.00').expect(200);
    const estimated = await profitOf(orderId);
    await complete('SHOPEE', externalOrderId);
    // Escrow for the order after the 15.00 refund was taken out of it.
    stubs.SHOPEE.setSettlement(externalOrderId, {
      entries: [
        { kind: 'CHANNEL_INCOME', amountMyr: '15.00', label: 'Order income', isFinal: true },
        { kind: 'FEE', amountMyr: '-1.20', label: 'Commission fee', isFinal: true },
      ],
    });
    await syncOrder(orderId).expect(200);

    const profit = await profitOf(orderId);

    // 15.00 - 1.20 - 16.00 cost + 8.00 credit; the 15.00 refund is shown, not subtracted again.
    expect(estimated).toMatchObject({ profitMyr: '22.00', isFinal: false });
    expect(estimated.infoLines).toEqual([{ refundId: refund.id, buyerRefundMyr: '15.00', note: 'Awaiting Shopee escrow; not in the estimate' }]);
    expect(profit).toMatchObject({ profitMyr: '5.80', isFinal: true, totals: { BUYER_REFUND: '0.00' } });
    expect(profit.infoLines).toEqual([{ refundId: refund.id, buyerRefundMyr: '15.00', note: 'Included in Shopee escrow' }]);
  });

  it('shows a Lazada refund awaiting finance figures as information, and nothing for one still undecided', async () => {
    const { externalOrderId, orderId } = await marketplaceOrder('LAZADA', 2);
    const approved = await marketplaceReturn('LAZADA', externalOrderId, 1, 'APPROVED');
    const undecided = await marketplaceOrder('LAZADA');
    await marketplaceReturn('LAZADA', undecided.externalOrderId, 1, 'REQUESTED');

    const profit = await profitOf(orderId);
    expect((await profitOf(undecided.orderId)).infoLines).toEqual([]);

    // Only the estimate exists, which does not net the refund.
    expect(profit.infoLines).toEqual([{ refundId: approved.id, buyerRefundMyr: '15.00', note: 'Awaiting Lazada finance; not in the estimate' }]);
    expect(profit).toMatchObject({ profitMyr: '14.00', isFinal: false });
  });

  it('converts and rounds each USD entry before summing', async () => {
    await prisma.pricingConfig.update({ where: { id: 1 }, data: { fxRateUsdMyr: '4.123456' } });
    try {
      const { orderId } = await deliveredOrder(2);

      const profit = await profitOf(orderId);

      // 2 x 8.246912 rounds to 2 x 8.25 = 16.50; summed first it would be 16.49.
      expect(profit).toMatchObject({ fxRateUsdMyr: '4.123456', totals: { CHANNEL_INCOME: '24.74', ESIM_COST: '-16.50' }, profitMyr: '8.24' });
    } finally {
      await prisma.pricingConfig.update({ where: { id: 1 }, data: { fxRateUsdMyr: '4' } });
    }
  });

  it('refuses an unknown order, a bad id and a missing key', async () => {
    const { orderId } = await placeOrder();

    await admin('get', 'orders/999999/profit').expect(404);
    await admin('get', 'orders/abc/profit').expect(400);
    await request(app.getHttpServer()).get(`/admin/orders/${orderId}/profit`).expect(401);
  });
});

describe('GET /admin/orders/profit', () => {
  const list = (query: string) => admin('get', `orders/profit${query}`);

  it('filters by channel and Malaysian day, newest first, in pages', async () => {
    const early = await placeOrder();
    const late = await placeOrder();
    const nextDay = await placeOrder();
    const shopee = await storedMarketplaceOrder('SHOPEE');
    const placedAt = (orderId: number, iso: string) => prisma.order.update({ where: { id: orderId }, data: { placedAt: new Date(iso) } });
    // 1 February in Malaysia runs from 31 January 16:00 UTC.
    await placedAt(early.orderId, '2025-01-31T16:00:00Z');
    await placedAt(late.orderId, '2025-02-01T15:59:59Z');
    await placedAt(nextDay.orderId, '2025-02-01T16:00:00Z');
    await placedAt(shopee.orderId, '2025-02-01T02:00:00Z');

    const day = '?from=2025-02-01&to=2025-02-01';
    const all = await list(day).expect(200);
    const second = await list(`${day}&channel=WEBSITE&limit=1&page=2`).expect(200);

    expect(all.body.orders.map((order: { orderId: number }) => order.orderId)).toEqual([late.orderId, shopee.orderId, early.orderId]);
    expect(all.body).toMatchObject({ total: 3, page: 1, limit: 50 });
    expect(second.body).toMatchObject({ total: 2, page: 2, limit: 1, orders: [{ orderId: early.orderId }] });
    expect(all.body.orders[2]).toEqual(await profitOf(early.orderId));
  });

  it('refuses a malformed query and a missing key', async () => {
    for (const query of ['?from=2025-02-30', '?to=yesterday', '?channel=AMAZON', '?limit=101', '?page=0']) await list(query).expect(400);
    await request(app.getHttpServer()).get('/admin/orders/profit').expect(401);
  });
});
