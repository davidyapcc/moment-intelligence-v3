import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import { CHANNEL_REGISTRY, type MarketplaceChannel } from '../src/channels/channel-adapters.js';
import { StubChannel, stubAdapters, type CannedOrderInput, type StubPush } from '../src/channels/stub/stub-channel.js';
import type { Channel } from '../src/generated/prisma/enums.js';
import { EsimPurchases } from '../src/orders/esim-purchases.js';
import { MarketplaceOrders } from '../src/orders/marketplace-orders.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { PROVIDER_CLIENT, ProviderError } from '../src/provider/provider-client.js';
import { StubProviderClient } from '../src/provider/stub-provider-client.js';
import { OutboxRelay } from '../src/queue/outbox-relay.js';
import { ORDERS_QUEUE, PURCHASES_QUEUE } from '../src/queue/outbox.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CHANNELS: Channel[] = ['WEBSITE', 'SHOPEE', 'LAZADA'];
/** Products 'P-1' and 'P-2' are on every channel; 'P-GONE' is discontinued. */
const PRODUCTS = [
  { code: 'P-1', netPriceUsd: '2.00', status: 'ACTIVE' as const },
  { code: 'P-2', netPriceUsd: '3.50', status: 'ACTIVE' as const },
  { code: 'P-GONE', netPriceUsd: '1.00', status: 'DISCONTINUED' as const },
];

const provider = new StubProviderClient('webhook-secret');
const stubs: Record<MarketplaceChannel, StubChannel> = {
  SHOPEE: new StubChannel('SHOPEE', 'shopee-secret'),
  LAZADA: new StubChannel('LAZADA', 'lazada-secret'),
};
const variationIds = new Map<string, number>();

let app: INestApplication<App>;
let prisma: PrismaService;
let relay: OutboxRelay;
let queues: Queue[];
let adminKey: string;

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
  queues = [ORDERS_QUEUE, PURCHASES_QUEUE].map((name) => app.get<Queue>(getQueueToken(name)));
  adminKey = process.env.ADMIN_API_KEY!;
  // The tests relay and poll by hand, so nothing happens between two assertions.
  relay.onApplicationShutdown();
  await queues[0]!.removeJobScheduler('poll-orders');
  await seedCatalogue();
});

beforeEach(async () => {
  await Promise.all(queues.map((queue) => queue.obliterate({ force: true })));
  await prisma.outboxMessage.deleteMany();
});

afterAll(async () => {
  await app.close();
});

async function seedCatalogue(): Promise<void> {
  for (const { code, netPriceUsd, status } of PRODUCTS) {
    const product = await prisma.providerProduct.create({
      data: { productCode: code, name: code, type: 'DAY_PASS', countryGroup: 'CN', dataPerDayMb: 1024, days: 7, netPriceUsd, status, lastSyncedAt: new Date() },
    });
    for (const channel of CHANNELS) {
      const listing = await prisma.listing.create({ data: { channel, title: `${channel} ${code}`, tierNames: ['Data'] } });
      const variation = await prisma.variation.create({
        data: { listingId: listing.id, channel, providerProductId: product.id, tierValues: ['1GB/Day'] },
      });
      variationIds.set(`${channel}:${code}`, variation.id);
    }
  }
}

/** Runs the outbox and both queues until nothing is left to do. */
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

function esimsOf(channel: Channel, externalOrderId: string) {
  return prisma.esim.findMany({
    where: { orderItem: { order: { channel, externalOrderId } } },
    include: { providerPurchases: { orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
  });
}

function findOrder(channel: Channel, externalOrderId: string) {
  return prisma.order.findUnique({ where: { channel_externalOrderId: { channel, externalOrderId } }, include: { items: true } });
}

function websiteBody(orderNo: string, items = [{ code: 'P-1', quantity: 1 }]) {
  return {
    orderNo,
    buyer: { name: 'Aina', email: 'aina@example.com' },
    items: items.map(({ code, quantity }) => ({ variationId: variationIds.get(`WEBSITE:${code}`)!, quantity })),
  };
}

function placeOrder(body: unknown) {
  return request(app.getHttpServer()).post('/orders').send(body as object);
}

function addOrder(channel: MarketplaceChannel, input: Partial<CannedOrderInput> = {}) {
  return stubs[channel].addOrder({ lines: [{ sellerSku: 'P-1', quantity: 1, unitPriceMyr: '12.00' }], ...input });
}

function sendPush(channel: MarketplaceChannel, { rawBody, headers }: StubPush) {
  return request(app.getHttpServer())
    .post(`/webhooks/${channel.toLowerCase()}`)
    .set(headers as Record<string, string>)
    .send(rawBody.toString());
}

/** Places a one-eSIM website order and returns that eSIM's id, without relaying it. */
async function pendingEsim(orderNo: string): Promise<number> {
  await placeOrder(websiteBody(orderNo)).expect(201);
  return (await esimsOf('WEBSITE', orderNo))[0]!.id;
}

describe('POST /orders (website)', () => {
  it('stores a multi-item order and buys one eSIM per unit, each with its own key and channelOrderNo', async () => {
    const body = websiteBody('W-MULTI', [{ code: 'P-1', quantity: 2 }, { code: 'P-2', quantity: 3 }]);

    const response = await placeOrder(body).expect(201);
    await drain();

    expect(response.body).toMatchObject({ orderNo: 'W-MULTI', channel: 'WEBSITE', buyer: body.buyer });
    expect(response.body.items.map((item: { unitPriceMyr: string }) => item.unitPriceMyr)).toEqual(['12.00', '21.00']);
    const esims = await esimsOf('WEBSITE', 'W-MULTI');
    expect(esims.map((esim) => [esim.status, esim.costUsd.toFixed(2)])).toEqual([
      ['PURCHASING', '2.00'],
      ['PURCHASING', '2.00'],
      ['PURCHASING', '3.50'],
      ['PURCHASING', '3.50'],
      ['PURCHASING', '3.50'],
    ]);
    const purchases = esims.flatMap((esim) => esim.providerPurchases);
    expect(purchases.map((p) => p.channelOrderNo).toSorted()).toEqual([1, 2, 3, 4, 5].map((n) => `WEB-W-MULTI-${n}`));
    expect(purchases.every((p) => p.status === 'ACCEPTED' && p.orderNo && UUID_V4.test(p.idempotencyKey))).toBe(true);
    expect(new Set(purchases.map((p) => p.idempotencyKey)).size).toBe(5);
  });

  it('answers a repeat with the existing order (200) and buys nothing more', async () => {
    const body = websiteBody('W-REPEAT', [{ code: 'P-1', quantity: 2 }, { code: 'P-2', quantity: 1 }]);
    const first = await placeOrder(body).expect(201);

    const second = await placeOrder({ ...body, items: body.items.toReversed() }).expect(200);
    await drain();

    expect(second.body.items).toEqual(first.body.items.map((item: object) => ({ ...item, esims: expect.any(Array) })));
    await expect(esimsOf('WEBSITE', 'W-REPEAT')).resolves.toHaveLength(3);
  });

  it('refuses the same order number with a different body (409)', async () => {
    const body = websiteBody('W-CONFLICT');
    await placeOrder(body).expect(201);

    await placeOrder(websiteBody('W-CONFLICT', [{ code: 'P-1', quantity: 2 }])).expect(409);
    await placeOrder({ ...body, buyer: { ...body.buyer, email: 'other@example.com' } }).expect(409);

    await expect(esimsOf('WEBSITE', 'W-CONFLICT')).resolves.toHaveLength(1);
  });

  it('creates the order once when two identical requests arrive together', async () => {
    const body = websiteBody('W-RACE', [{ code: 'P-1', quantity: 3 }]);

    const responses = await Promise.all([placeOrder(body), placeOrder(body)]);

    expect(responses.map((r) => r.status).toSorted()).toEqual([200, 201]);
    await expect(esimsOf('WEBSITE', 'W-RACE')).resolves.toHaveLength(3);
  });

  it.each([
    ['a variation of another channel', () => [{ variationId: variationIds.get('SHOPEE:P-1')!, quantity: 1 }]],
    ['a discontinued product', () => [{ variationId: variationIds.get('WEBSITE:P-GONE')!, quantity: 1 }]],
    ['an unknown variation', () => [{ variationId: 999_999, quantity: 1 }]],
    ['quantity 0', () => [{ variationId: variationIds.get('WEBSITE:P-1')!, quantity: 0 }]],
    ['quantity 11', () => [{ variationId: variationIds.get('WEBSITE:P-1')!, quantity: 11 }]],
    ['no items', () => []],
    ['the same variation twice', () => [1, 2].map((quantity) => ({ variationId: variationIds.get('WEBSITE:P-1')!, quantity }))],
  ])('refuses %s (400)', async (_case, items) => {
    await placeOrder({ ...websiteBody('W-BAD'), items: items() }).expect(400);

    await expect(findOrder('WEBSITE', 'W-BAD')).resolves.toBeNull();
  });

  it.each([
    ['an order number with spaces', { orderNo: 'W 1' }],
    ['a bad email', { buyer: { name: 'Aina', email: 'nope' } }],
    ['an unknown field', { unitPriceMyr: '0.01' }],
    ['a NUL character in the name', { buyer: { name: 'A\u0000', email: 'aina@example.com' } }],
  ])('refuses %s (400)', async (_case, change) => {
    await placeOrder({ ...websiteBody('W-BAD'), ...change }).expect(400);
  });
});

describe('marketplace pushes and polling', () => {
  it('rejects a bad signature (401) and stores nothing', async () => {
    const order = addOrder('SHOPEE');
    const push = stubs.SHOPEE.orderPush(order.externalOrderId, 1);
    const before = await prisma.inboundEvent.count();

    await sendPush('SHOPEE', { ...push, headers: { ...push.headers, authorization: 'forged' } }).expect(401);

    await expect(prisma.inboundEvent.count()).resolves.toBe(before);
    await expect(prisma.outboxMessage.count()).resolves.toBe(0);
  });

  it.each(['SHOPEE', 'LAZADA'] as const)('%s: a push buys one eSIM per unit, and the same push again does nothing', async (channel) => {
    const order = addOrder(channel, { lines: [{ sellerSku: 'P-1', quantity: 2, unitPriceMyr: '15.00' }, { sellerSku: 'P-2', quantity: 1, unitPriceMyr: '22.00' }] });
    const push = stubs[channel].orderPush(order.externalOrderId, 100);

    const first = await sendPush(channel, push).expect(200);
    await sendPush(channel, push).expect(200);
    await expect(prisma.outboxMessage.count()).resolves.toBe(1);
    await drain();

    expect(first.text).toBe('');
    const esims = await esimsOf(channel, order.externalOrderId);
    expect(esims.map((esim) => esim.providerPurchases.length)).toEqual([1, 1, 1]);
    const prefix = channel === 'SHOPEE' ? 'SHP' : 'LZD';
    expect(esims[0]!.providerPurchases[0]!.channelOrderNo).toBe(`${prefix}-${order.externalOrderId}-1`);
    const stored = await findOrder(channel, order.externalOrderId);
    expect(stored!.channelStatus).toBe(order.rawStatus);
    expect(stored!.items.map((item) => item.unitPriceMyr.toFixed(2)).toSorted()).toEqual(['15.00', '22.00']);
    const event = await prisma.inboundEvent.findFirstOrThrow({ orderBy: { id: 'desc' } });
    expect(event).toMatchObject({ processedAt: expect.any(Date), error: null });
  });

  it('buys once when a push and then a poll see the same order', async () => {
    const order = addOrder('SHOPEE', { lines: [{ sellerSku: 'P-1', quantity: 2, unitPriceMyr: '12.00' }] });
    await sendPush('SHOPEE', stubs.SHOPEE.orderPush(order.externalOrderId, 200)).expect(200);
    await drain();

    await app.get(MarketplaceOrders).poll();
    await drain();

    await expect(esimsOf('SHOPEE', order.externalOrderId)).resolves.toHaveLength(2);
  });

  it('stores an unpaid order without buying, then buys once when it is READY', async () => {
    const order = addOrder('SHOPEE', { state: 'AWAITING_PAYMENT' });
    await sendPush('SHOPEE', stubs.SHOPEE.orderPush(order.externalOrderId, 300)).expect(200);
    await drain();
    await expect(findOrder('SHOPEE', order.externalOrderId)).resolves.toMatchObject({ channelStatus: 'UNPAID' });
    await expect(esimsOf('SHOPEE', order.externalOrderId)).resolves.toHaveLength(0);

    stubs.SHOPEE.setOrderState(order.externalOrderId, 'READY');
    await sendPush('SHOPEE', stubs.SHOPEE.orderPush(order.externalOrderId, 301)).expect(200);
    await drain();
    await app.get(MarketplaceOrders).poll();
    await drain();

    await expect(findOrder('SHOPEE', order.externalOrderId)).resolves.toMatchObject({ channelStatus: 'READY_TO_SHIP' });
    await expect(esimsOf('SHOPEE', order.externalOrderId)).resolves.toHaveLength(1);
  });

  it('buys nothing for an order cancelled before it was READY', async () => {
    const order = addOrder('LAZADA', { state: 'AWAITING_PAYMENT' });
    await app.get(MarketplaceOrders).poll();
    stubs.LAZADA.setOrderState(order.externalOrderId, 'CANCELLED');
    await app.get(MarketplaceOrders).poll();

    await expect(findOrder('LAZADA', order.externalOrderId)).resolves.toMatchObject({ channelStatus: 'canceled' });
    await expect(esimsOf('LAZADA', order.externalOrderId)).resolves.toHaveLength(0);
  });

  it('buys what the order holds when it becomes READY, not what it held at first sight', async () => {
    const input = { externalOrderId: 'LZD-SHRUNK', state: 'AWAITING_PAYMENT' as const };
    addOrder('LAZADA', { ...input, lines: [{ sellerSku: 'P-1', quantity: 3, unitPriceMyr: '12.00' }] });
    await app.get(MarketplaceOrders).poll();

    // Two units were cancelled before payment: Lazada leaves them out of the lines.
    addOrder('LAZADA', { ...input, state: 'READY' });
    await app.get(MarketplaceOrders).poll();

    await expect(esimsOf('LAZADA', 'LZD-SHRUNK')).resolves.toHaveLength(1);
  });

  it('does not store an order with an unknown SKU, records why, and picks it up once fixed', async () => {
    const order = addOrder('SHOPEE', { lines: [{ sellerSku: 'P-1', quantity: 1, unitPriceMyr: '12.00' }, { sellerSku: 'NOPE', quantity: 1, unitPriceMyr: '9.00' }] });

    await sendPush('SHOPEE', stubs.SHOPEE.orderPush(order.externalOrderId, 400)).expect(200);
    await drain();

    await expect(findOrder('SHOPEE', order.externalOrderId)).resolves.toBeNull();
    const event = await prisma.inboundEvent.findFirstOrThrow({ orderBy: { id: 'desc' } });
    expect(event.error).toContain('NOPE');
    expect(event.processedAt).toBeNull();

    addOrder('SHOPEE', { externalOrderId: order.externalOrderId });
    await app.get(MarketplaceOrders).poll();
    await expect(esimsOf('SHOPEE', order.externalOrderId)).resolves.toHaveLength(1);
  });

  it('buys a pushed order whose SKU was fixed after the poll window passed', async () => {
    const order = addOrder('SHOPEE', { lines: [{ sellerSku: 'LATE', quantity: 1, unitPriceMyr: '12.00' }] });
    await sendPush('SHOPEE', stubs.SHOPEE.orderPush(order.externalOrderId, 500)).expect(200);
    await drain();

    addOrder('SHOPEE', { externalOrderId: order.externalOrderId });
    // Two hours on, the platform no longer lists the order as updated in the last hour.
    await app.get(MarketplaceOrders).poll(new Date(Date.now() + 2 * 3_600_000));

    await expect(esimsOf('SHOPEE', order.externalOrderId)).resolves.toHaveLength(1);
    const event = await prisma.inboundEvent.findFirstOrThrow({ orderBy: { id: 'desc' } });
    expect(event).toMatchObject({ processedAt: expect.any(Date), error: null });
  });

  it('retries an order with several failed pushes once per poll, and clears them all', async () => {
    const order = addOrder('LAZADA', { lines: [{ sellerSku: 'NOT-YET', quantity: 1, unitPriceMyr: '12.00' }] });
    for (const updateTime of [600, 601, 602]) {
      await sendPush('LAZADA', stubs.LAZADA.orderPush(order.externalOrderId, updateTime)).expect(200);
    }
    await drain();
    const later = () => new Date(Date.now() + 2 * 3_600_000);
    const fetchOrder = vi.spyOn(stubs.LAZADA, 'fetchOrder');
    const fetches = () => fetchOrder.mock.calls.filter(([id]) => id === order.externalOrderId).length;

    await app.get(MarketplaceOrders).poll(later());
    expect(fetches()).toBe(1);

    addOrder('LAZADA', { externalOrderId: order.externalOrderId });
    await app.get(MarketplaceOrders).poll(later());
    fetchOrder.mockRestore();

    const events = await prisma.inboundEvent.findMany({ orderBy: { id: 'desc' }, take: 3 });
    expect(events.map(({ processedAt, error }) => [processedAt !== null, error])).toEqual([[true, null], [true, null], [true, null]]);
  });

  it('does not hold a push behind another order that is slow to fetch', async () => {
    const [slow, quick] = [addOrder('SHOPEE'), addOrder('SHOPEE')];
    const fetch = stubs.SHOPEE.fetchOrder.bind(stubs.SHOPEE);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const fetchOrder = vi.spyOn(stubs.SHOPEE, 'fetchOrder').mockImplementation(async (id) => {
      if (id === slow.externalOrderId) await held;
      return fetch(id);
    });
    await sendPush('SHOPEE', stubs.SHOPEE.orderPush(slow.externalOrderId, 700)).expect(200);
    await sendPush('SHOPEE', stubs.SHOPEE.orderPush(quick.externalOrderId, 700)).expect(200);
    await relay.relayBatch();

    try {
      await vi.waitFor(async () => expect(await findOrder('SHOPEE', quick.externalOrderId)).not.toBeNull(), { timeout: 3_000 });
    } finally {
      release();
      await drain();
      fetchOrder.mockRestore();
    }
  });

  it('maps a line by the platform SKU id when the seller SKU matches nothing', async () => {
    await prisma.variation.update({ where: { id: variationIds.get('SHOPEE:P-2')! }, data: { externalSkuId: 'MODEL-2' } });
    const order = addOrder('SHOPEE', { lines: [{ sellerSku: 'renamed', externalSkuId: 'MODEL-2', quantity: 1, unitPriceMyr: '20.00' }] });

    await app.get(MarketplaceOrders).poll();

    const stored = await findOrder('SHOPEE', order.externalOrderId);
    expect(stored!.items.map((item) => item.variationId)).toEqual([variationIds.get('SHOPEE:P-2')]);
  });

  it('keeps polling the other channel when one cannot be listed', async () => {
    const order = addOrder('LAZADA');
    stubs.SHOPEE.failNext(new Error('Shopee is down'));

    await app.get(MarketplaceOrders).poll();

    await expect(esimsOf('LAZADA', order.externalOrderId)).resolves.toHaveLength(1);
  });
});

describe('buying from the provider', () => {
  it('retries a timeout with the same key, through the queue', async () => {
    const esimId = await pendingEsim('W-TIMEOUT');
    const calls = vi.spyOn(provider, 'createOrder');
    provider.failNext(new ProviderError('Provider request timed out', true));

    await drain();

    const [first, second] = calls.mock.calls;
    expect(calls).toHaveBeenCalledTimes(2);
    expect(second).toEqual(first);
    const purchases = await prisma.providerPurchase.findMany({ where: { esimId } });
    expect(purchases).toEqual([expect.objectContaining({ status: 'ACCEPTED', idempotencyKey: first![2] })]);
    calls.mockRestore();
  }, 20_000);

  it('buys once when the same eSIM is handed to two workers at once', async () => {
    const esimId = await pendingEsim('W-TWICE');
    const purchases = app.get(EsimPurchases);

    await Promise.all([purchases.buy(esimId), purchases.buy(esimId)]);
    await purchases.buy(esimId);

    await expect(prisma.providerPurchase.count({ where: { esimId } })).resolves.toBe(1);
    await expect(provider.findOrders({ channelOrderNo: 'WEB-W-TWICE-1' })).resolves.toHaveLength(1);
  });

  it('fails the eSIM on a permanent error, and never buys again by itself', async () => {
    const esimId = await pendingEsim('W-PERMANENT');
    provider.failNext(new ProviderError('Provider error 5000/4010 balance too low', false, '5000', '4010'));

    await drain();
    await app.get(EsimPurchases).buy(esimId);

    const [esim] = await esimsOf('WEBSITE', 'W-PERMANENT');
    expect(esim!.status).toBe('FAILED');
    expect(esim!.providerPurchases).toEqual([
      expect.objectContaining({ status: 'FAILED', errorCode: '4010', errorMessage: 'Provider error 5000/4010 balance too low' }),
    ]);
  });
});

describe('POST /admin/esims/:id/retry', () => {
  const retry = (id: number | string, key = adminKey) =>
    request(app.getHttpServer()).post(`/admin/esims/${id}/retry`).set(ADMIN_API_KEY_HEADER, key);

  it('buys again with a new key and the same channelOrderNo after a failed purchase', async () => {
    const esimId = await pendingEsim('W-RETRY');
    provider.failNext(new ProviderError('Provider error 5000/4010 balance too low', false, '5000', '4010'));
    await drain();

    await retry(esimId).expect(202);
    await retry(esimId).expect(409);
    await drain();

    const [esim] = await esimsOf('WEBSITE', 'W-RETRY');
    const [failed, live] = esim!.providerPurchases;
    expect(esim!.status).toBe('PURCHASING');
    expect(esim!.providerPurchases).toHaveLength(2);
    expect(live).toMatchObject({ status: 'ACCEPTED', channelOrderNo: failed!.channelOrderNo });
    expect(live!.idempotencyKey).not.toBe(failed!.idempotencyKey);
  });

  it('refuses an eSIM whose purchase has not failed (409)', async () => {
    const esimId = await pendingEsim('W-NOT-FAILED');

    await retry(esimId).expect(409);
    await drain();
    await retry(esimId).expect(409);
  });

  it('needs the admin key and a known eSIM', async () => {
    await retry(1, 'wrong').expect(401);
    await retry(999_999).expect(404);
    await retry('abc').expect(400);
    await retry('3000000000').expect(400);
  });
});

describe('OutboxRelay', () => {
  it('leaves messages nothing consumes yet PENDING', async () => {
    const row = await prisma.outboxMessage.create({ data: { type: 'listing-prices-changed', payload: { listingId: 1 } } });

    await expect(relay.relayBatch()).resolves.toBe(0);
    await expect(prisma.outboxMessage.findUniqueOrThrow({ where: { id: row.id } })).resolves.toMatchObject({ status: 'PENDING' });
  });
});
