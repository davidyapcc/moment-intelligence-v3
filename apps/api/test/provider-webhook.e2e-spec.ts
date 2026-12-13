import { getQueueToken } from '@nestjs/bullmq';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import { CHANNEL_REGISTRY, type MarketplaceChannel } from '../src/channels/channel-adapters.js';
import { LazadaError } from '../src/channels/lazada/lazada-client.js';
import { StubChannel, stubAdapters } from '../src/channels/stub/stub-channel.js';
import type { Channel } from '../src/generated/prisma/enums.js';
import { EsimDelivery } from '../src/orders/esim-delivery.js';
import { EsimPurchases } from '../src/orders/esim-purchases.js';
import { MarketplaceOrders } from '../src/orders/marketplace-orders.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { PROVIDER_CLIENT, ProviderError } from '../src/provider/provider-client.js';
import { StubProviderClient, type WebhookBody } from '../src/provider/stub-provider-client.js';
import { signWebhook } from '../src/provider/webhook-signature.js';
import { OutboxRelay } from '../src/queue/outbox-relay.js';
import { DELIVERIES_QUEUE, ORDERS_QUEUE, PURCHASES_QUEUE } from '../src/queue/outbox.js';

const ACK = { code: '0000', msg: 'success' };
const BUYER_EMAIL = 'aina@example.com';
const SECRET = process.env.PROVIDER_WEBHOOK_SECRET!;

const provider = new StubProviderClient(SECRET);
const stubs: Record<MarketplaceChannel, StubChannel> = {
  SHOPEE: new StubChannel('SHOPEE', 'shopee-secret'),
  LAZADA: new StubChannel('LAZADA', 'lazada-secret'),
};
const variationIds = new Map<Channel, number>();

let app: INestApplication<App>;
let prisma: PrismaService;
let relay: OutboxRelay;
let queues: Queue[];
let logs: string[];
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
  queues = [ORDERS_QUEUE, PURCHASES_QUEUE, DELIVERIES_QUEUE].map((name) => app.get<Queue>(getQueueToken(name)));
  // The tests relay by hand, so nothing happens between two assertions.
  relay.onApplicationShutdown();
  await queues[0]!.removeJobScheduler('poll-orders');
  await seedCatalogue();
});

beforeEach(async () => {
  await Promise.all(queues.map((queue) => queue.obliterate({ force: true })));
  await prisma.outboxMessage.deleteMany();
  logs = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => void logs.push(String(message)));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
});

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

/** Runs the outbox and the queues until nothing is left to do. */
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

interface Unit {
  esimId: number;
  externalOrderId: string;
  idempotencyKey: string;
  orderNo: string;
}

/** A website order whose eSIMs are bought (purchases ACCEPTED, waiting for the webhook). */
async function boughtOrder(quantity = 1): Promise<Unit[]> {
  const externalOrderId = `W-${++orderCount}`;
  await request(app.getHttpServer())
    .post('/orders')
    .send({ orderNo: externalOrderId, buyer: { name: 'Aina', email: BUYER_EMAIL }, items: [{ variationId: variationIds.get('WEBSITE'), quantity }] })
    .expect(201);
  await drain();
  return unitsOf('WEBSITE', externalOrderId);
}

async function marketplaceOrder(channel: MarketplaceChannel, quantity = 1) {
  const order = stubs[channel].addOrder({ lines: [{ sellerSku: 'P-1', quantity, unitPriceMyr: '12.00' }] });
  await app.get(MarketplaceOrders).sync(channel, order.externalOrderId);
  await drain();
  return { lineIds: order.lines[0]!.externalLineIds, units: await unitsOf(channel, order.externalOrderId) };
}

async function unitsOf(channel: Channel, externalOrderId: string): Promise<Unit[]> {
  const esims = await prisma.esim.findMany({
    where: { orderItem: { order: { channel, externalOrderId } } },
    include: { providerPurchases: { orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
  });
  return esims.map((esim) => {
    const { idempotencyKey, orderNo } = esim.providerPurchases.at(-1)!;
    return { esimId: esim.id, externalOrderId, idempotencyKey, orderNo: orderNo! };
  });
}

/** An eSIM whose create call got a permanent error although the provider took the order. */
async function failedOnCreate(): Promise<Unit> {
  const create = provider.createOrder.bind(provider);
  let orderNo = '';
  const spy = vi.spyOn(provider, 'createOrder').mockImplementationOnce(async (...args) => {
    orderNo = await create(...args);
    throw new ProviderError('Provider error 5000/4010 balance too low', false, '5000', '4010');
  });
  const [unit] = await boughtOrder();
  spy.mockRestore();
  return { ...unit!, orderNo };
}

function send(body: unknown) {
  return request(app.getHttpServer()).post('/webhooks/provider').send(body as object);
}

async function deliver(body: unknown): Promise<void> {
  const response = await send(body).expect(200);
  expect(response.body).toEqual(ACK);
}

function signed(data: Record<string, unknown>): WebhookBody {
  const body = { ...ACK, timestamp: '2026-01-01T00:00:00Z', data };
  return { ...body, sign: signWebhook(body, SECRET) };
}

function profileEvent(iccid: string, state: string, updateTime: string) {
  return signed({ eventType: 4, businessType: 'ESIM', data: [{ iccid, state, installCount: '1', updateTime, iccidOrderList: ['PV1'] }] });
}

function orderEvent(orderNo: string, orderStatus: string, statusChangeTime: string) {
  return signed({ eventType: 5, businessType: 'ESIM', data: [{ orderNo, channelOrderNo: 'WEB-1', iccid: '1', orderStatus, statusChangeTime }] });
}

function esim(id: number) {
  return prisma.esim.findUniqueOrThrow({ where: { id }, include: { providerPurchases: { orderBy: { id: 'asc' } } } });
}

const sentTo = (lpaString: string) => logs.filter((line) => line.startsWith('Stub') && line.includes(lpaString));
const lpaOf = (body: WebhookBody) => (body.data as { orderInfo: { qrCode: string } }).orderInfo.qrCode;
const outboxTypes = async () => (await prisma.outboxMessage.findMany({ where: { status: 'PENDING' }, orderBy: { id: 'asc' } })).map((row) => row.type);
const lastEvent = () => prisma.inboundEvent.findFirstOrThrow({ orderBy: { id: 'desc' } });

describe('POST /webhooks/provider: order created', () => {
  it('rejects a bad signature (401) and changes nothing', async () => {
    const [unit] = await boughtOrder();
    const body = provider.orderCreatedWebhook(unit!.orderNo);
    const before = await prisma.inboundEvent.count();

    await send({ ...body, sign: '0'.repeat(32) }).expect(401);
    await send({ ...body, code: '5044' }).expect(401);
    await send([body]).expect(401);

    await expect(prisma.inboundEvent.count()).resolves.toBe(before);
    await expect(esim(unit!.esimId)).resolves.toMatchObject({ status: 'PURCHASING', iccid: null });
  });

  it('issues the eSIM, queues its delivery and delivers it once', async () => {
    const [unit] = await boughtOrder();
    const body = provider.orderCreatedWebhook(unit!.orderNo);
    const lpaString = lpaOf(body);

    await deliver(body);

    const issued = await esim(unit!.esimId);
    expect(issued).toMatchObject({ status: 'ISSUED', lpaString, flaggedReason: null, deliveredAt: null });
    expect(issued.iccid).toMatch(/^899725023/);
    expect(issued.providerPurchases).toEqual([expect.objectContaining({ status: 'ISSUED', iccid: issued.iccid, lpaString })]);
    await expect(outboxTypes()).resolves.toEqual(['deliver-esim']);

    await drain();

    await expect(esim(unit!.esimId)).resolves.toMatchObject({ status: 'DELIVERED', deliveredAt: expect.any(Date) });
    expect(sentTo(lpaString)).toEqual([expect.stringContaining(BUYER_EMAIL)]);
  });

  it('changes nothing and delivers nothing twice for repeats of an event, also ones arriving together', async () => {
    const [unit] = await boughtOrder();
    const body = provider.orderCreatedWebhook(unit!.orderNo);

    await Promise.all([deliver(body), deliver(body)]);
    await deliver(body);
    await drain();
    await deliver(body);
    await drain();

    await expect(prisma.inboundEvent.count({ where: { dedupeKey: `1:${unit!.idempotencyKey}` } })).resolves.toBe(1);
    expect(sentTo(lpaOf(body))).toHaveLength(1);
  });

  it('delivers each eSIM of an order on its own', async () => {
    const [first, second] = await boughtOrder(2);

    await deliver(provider.orderCreatedWebhook(first!.orderNo, '5044'));
    await deliver(provider.orderCreatedWebhook(second!.orderNo));
    await drain();

    await expect(esim(first!.esimId)).resolves.toMatchObject({ status: 'FAILED' });
    await expect(esim(second!.esimId)).resolves.toMatchObject({ status: 'DELIVERED' });
  });

  it.each(['5044', '4010'])('fails the unit with the reason on %s, without buying again', async (code) => {
    const [unit] = await boughtOrder();

    await deliver(provider.orderCreatedWebhook(unit!.orderNo, code));
    await drain();

    const failed = await esim(unit!.esimId);
    expect(failed.status).toBe('FAILED');
    expect(failed.providerPurchases).toEqual([expect.objectContaining({ status: 'FAILED', errorCode: code, errorMessage: 'failed' })]);
  });

  it.each([
    ['the eSIM', undefined],
    ['the failure', '5044'],
  ])('keeps what %s event said when it arrives before the create response was saved', async (_case, failureCode) => {
    const create = provider.createOrder.bind(provider);
    vi.spyOn(provider, 'createOrder').mockImplementationOnce(async (...args) => {
      const orderNo = await create(...args);
      await deliver(provider.orderCreatedWebhook(orderNo, failureCode));
      return orderNo;
    });

    const [unit] = await boughtOrder();

    const saved = await esim(unit!.esimId);
    expect(saved.status).toBe(failureCode ? 'FAILED' : 'DELIVERED');
    expect(saved.providerPurchases).toEqual([
      expect.objectContaining({ status: failureCode ? 'FAILED' : 'ISSUED', orderNo: expect.stringMatching(/^PVSTUB/) }),
    ]);
  });

  it('matches by orderNo, then channelOrderNo, when the event has no idempotencyKey', async () => {
    const [byOrderNo, byChannelOrderNo] = await boughtOrder(2);
    const { channelOrderNo } = (await esim(byChannelOrderNo!.esimId)).providerPurchases[0]!;
    const info = (iccid: string) => ({ iccid, qrCode: `LPA:1$x$${iccid}` });

    await deliver(signed({ eventType: 1, orderInfo: { orderNo: byOrderNo!.orderNo, ...info('111') } }));
    await deliver(signed({ eventType: 1, orderInfo: { orderNo: 'PV-RENUMBERED', channelOrderNo, ...info('222') } }));

    await expect(esim(byOrderNo!.esimId)).resolves.toMatchObject({ status: 'ISSUED', iccid: '111' });
    await expect(esim(byChannelOrderNo!.esimId)).resolves.toMatchObject({ status: 'ISSUED', iccid: '222' });
  });

  it('acknowledges an order it does not know and records why', async () => {
    const [unit] = await boughtOrder();
    const { channelOrderNo } = (await esim(unit!.esimId)).providerPurchases[0]!;
    const orderInfo = { orderNo: 'PV-UNKNOWN', channelOrderNo, iccid: '333', qrCode: 'LPA:1$x$333' };

    await deliver(signed({ eventType: 1, idempotencyKey: 'not-ours', orderInfo }));

    await expect(lastEvent()).resolves.toMatchObject({ dedupeKey: '1:not-ours', error: expect.stringContaining('No provider purchase') });
    await expect(esim(unit!.esimId)).resolves.toMatchObject({ status: 'PURCHASING' });
  });

  it.each([
    ['an unknown event type', { eventType: 9, businessType: 'ESIM' }],
    ['no event type', { businessType: 'ESIM' }],
    ['a success without its QR code', { eventType: 1, idempotencyKey: 'k', orderInfo: { orderNo: 'PV1', iccid: '1' } }],
    ['a profile event without a time', { eventType: 4, data: [{ iccid: '1', state: 'Installed' }] }],
  ])('acknowledges %s, logging it and changing nothing', async (_case, data) => {
    const body = signed(data);

    await deliver(body);

    await expect(lastEvent()).resolves.toMatchObject({ dedupeKey: `unread:${body.sign}`, processedAt: null });
    expect(logs.some((line) => line.includes('Provider event'))).toBe(true);
    await expect(outboxTypes()).resolves.toEqual([]);
  });
});

describe('a success that arrives late', () => {
  it('stores it but delivers nothing for a refunded eSIM, and flags it', async () => {
    const [unit] = await boughtOrder();
    await prisma.esim.update({ where: { id: unit!.esimId }, data: { status: 'REFUNDED' } });
    const body = provider.orderCreatedWebhook(unit!.orderNo);

    await deliver(body);
    await drain();

    const refunded = await esim(unit!.esimId);
    expect(refunded).toMatchObject({ status: 'REFUNDED', flaggedReason: expect.stringContaining('refunded') });
    expect(refunded.providerPurchases[0]).toMatchObject({ status: 'ISSUED', lpaString: lpaOf(body) });
    expect(sentTo(lpaOf(body))).toEqual([]);
  });

  it('leaves a refunded eSIM refunded on a failure', async () => {
    const [unit] = await boughtOrder();
    await prisma.esim.update({ where: { id: unit!.esimId }, data: { status: 'REFUNDED' } });

    await deliver(provider.orderCreatedWebhook(unit!.orderNo, '5044'));

    await expect(esim(unit!.esimId)).resolves.toMatchObject({ status: 'REFUNDED' });
  });

  it('issues and delivers from a purchase we had marked failed', async () => {
    const unit = await failedOnCreate();
    await expect(esim(unit.esimId)).resolves.toMatchObject({ status: 'FAILED' });

    await deliver(provider.orderCreatedWebhook(unit.orderNo));
    await drain();

    const saved = await esim(unit.esimId);
    expect(saved).toMatchObject({ status: 'DELIVERED', flaggedReason: null });
    expect(saved.providerPurchases).toEqual([expect.objectContaining({ status: 'ISSUED', orderNo: unit.orderNo, errorCode: null })]);
  });

  it('stores both and flags when a retry already started a second purchase', async () => {
    const unit = await failedOnCreate();
    await app.get(EsimPurchases).retry(unit.esimId);
    await drain();
    const late = provider.orderCreatedWebhook(unit.orderNo);

    await deliver(late);
    await drain();

    let saved = await esim(unit.esimId);
    expect(saved).toMatchObject({ status: 'PURCHASING', iccid: null, flaggedReason: expect.stringContaining('two eSIMs') });
    expect(saved.providerPurchases.map((p) => [p.status, p.lpaString])).toEqual([['FAILED', lpaOf(late)], ['ACCEPTED', null]]);
    expect(sentTo(lpaOf(late))).toEqual([]);

    const second = provider.orderCreatedWebhook(saved.providerPurchases[1]!.orderNo!);
    await deliver(second);
    await drain();

    saved = await esim(unit.esimId);
    expect(saved).toMatchObject({ status: 'DELIVERED', lpaString: lpaOf(second), flaggedReason: expect.any(String) });
    expect(sentTo(lpaOf(second))).toHaveLength(1);
  });

  it.each(['its webhook', 'the create call'])(
    'delivers the first eSIM when the second purchase then fails on %s',
    async (path) => {
      const unit = await failedOnCreate();
      await app.get(EsimPurchases).retry(unit.esimId);
      // For the webhook the second purchase is sent first; for the create call it still waits in the outbox.
      if (path === 'its webhook') await drain();
      const late = provider.orderCreatedWebhook(unit.orderNo);
      await deliver(late);

      if (path === 'its webhook') {
        const second = (await esim(unit.esimId)).providerPurchases[1]!;
        await deliver(provider.orderCreatedWebhook(second.orderNo!, '5044'));
      } else {
        provider.failNext(new ProviderError('Provider error 5000/4010 balance too low', false, '5000', '4010'));
      }
      await drain();

      const saved = await esim(unit.esimId);
      expect(saved).toMatchObject({ status: 'DELIVERED', lpaString: lpaOf(late), flaggedReason: expect.any(String) });
      expect(saved.providerPurchases.map((p) => [p.status, p.errorCode])).toEqual([
        ['ISSUED', null],
        ['FAILED', path === 'its webhook' ? '5044' : '4010'],
      ]);
      expect(sentTo(lpaOf(late))).toHaveLength(1);
      await expect(app.get(EsimPurchases).retry(unit.esimId)).rejects.toThrow('only one whose purchase failed');
    },
  );

  it('keeps the delivered eSIM when the first purchase succeeds after the second', async () => {
    const unit = await failedOnCreate();
    await app.get(EsimPurchases).retry(unit.esimId);
    await drain();
    const second = provider.orderCreatedWebhook((await esim(unit.esimId)).providerPurchases[1]!.orderNo!);
    await deliver(second);
    await drain();
    const late = provider.orderCreatedWebhook(unit.orderNo);

    await deliver(late);
    await drain();

    const saved = await esim(unit.esimId);
    expect(saved).toMatchObject({ status: 'DELIVERED', lpaString: lpaOf(second), flaggedReason: expect.any(String) });
    expect(saved.providerPurchases[0]).toMatchObject({ status: 'FAILED', lpaString: lpaOf(late) });
    expect(sentTo(lpaOf(late))).toEqual([]);
  });
});

describe('POST /webhooks/provider: status events', () => {
  async function issued() {
    const [unit] = await boughtOrder();
    await deliver(provider.orderCreatedWebhook(unit!.orderNo));
    await drain();
    return { ...unit!, iccid: (await esim(unit!.esimId)).iccid! };
  }

  it('records profile and order statuses, keeping the newest when they arrive out of order', async () => {
    const { esimId, iccid, orderNo } = await issued();

    await deliver(profileEvent(iccid, 'Enabled', '2026-01-02T00:00:00Z'));
    await deliver(profileEvent(iccid, 'Installed', '2026-01-01T00:00:00Z'));
    await deliver(orderEvent(orderNo, 'INUSE', '2026-01-01T12:00:00Z'));
    await deliver(orderEvent(orderNo, 'NOTACTIVE', '2026-01-01T00:00:00Z'));

    await expect(esim(esimId)).resolves.toMatchObject({
      status: 'DELIVERED',
      profileStatus: 'Enabled',
      profileStatusAt: new Date('2026-01-02T00:00:00Z'),
      providerOrderStatus: 'INUSE',
      providerOrderStatusAt: new Date('2026-01-01T12:00:00Z'),
    });
  });

  it('updates a refunded eSIM without reviving it, and stores a repeat once', async () => {
    const { esimId, iccid } = await issued();
    await prisma.esim.update({ where: { id: esimId }, data: { status: 'REFUNDED' } });
    const event = profileEvent(iccid, 'Installed', '2026-01-03T00:00:00Z');

    await deliver(event);
    await deliver(event);

    await expect(esim(esimId)).resolves.toMatchObject({ status: 'REFUNDED', profileStatus: 'Installed' });
    await expect(prisma.inboundEvent.count({ where: { dedupeKey: `4:${iccid}:2026-01-03T00:00:00Z` } })).resolves.toBe(1);
  });

  it('acknowledges an ICCID or orderNo it does not know', async () => {
    await deliver(profileEvent('000', 'Installed', '2026-01-01T00:00:00Z'));
    await deliver(orderEvent('PV-NONE', 'INUSE', '2026-01-01T00:00:00Z'));

    expect(logs.filter((line) => line.includes('No eSIM'))).toHaveLength(2);
  });
});

describe('delivery', () => {
  it('tells Lazada each unit was delivered, by its order_item_id', async () => {
    const { lineIds, units } = await marketplaceOrder('LAZADA', 2);
    stubs.LAZADA.deliveries.length = 0;

    for (const unit of units.toReversed()) await deliver(provider.orderCreatedWebhook(unit.orderNo));
    await drain();

    const delivered = stubs.LAZADA.deliveries.map((d) => [d.externalOrderId, ...d.externalLineIds]);
    expect(delivered.toSorted()).toEqual(lineIds.map((id) => [units[0]!.externalOrderId, id]).toSorted());
    await expect(esim(units[1]!.esimId)).resolves.toMatchObject({ status: 'DELIVERED' });
  });

  it('sends a Shopee eSIM through the stubbed chat', async () => {
    const { units } = await marketplaceOrder('SHOPEE');
    const body = provider.orderCreatedWebhook(units[0]!.orderNo);

    await deliver(body);
    await drain();

    expect(sentTo(lpaOf(body))).toEqual([expect.stringContaining('Shopee chat')]);
    await expect(esim(units[0]!.esimId)).resolves.toMatchObject({ status: 'DELIVERED' });
  });

  it('resends once and marks once after a crash between send and mark', async () => {
    const { units } = await marketplaceOrder('LAZADA');
    const { esimId, orderNo } = units[0]!;
    const body = provider.orderCreatedWebhook(orderNo);
    await deliver(body);
    const delivery = app.get(EsimDelivery);
    stubs.LAZADA.failNext(new Error('the worker died'));

    await expect(delivery.deliver(esimId)).rejects.toThrow('the worker died');
    await expect(esim(esimId)).resolves.toMatchObject({ status: 'ISSUED' });
    await delivery.deliver(esimId);
    const { deliveredAt } = await esim(esimId);
    await delivery.deliver(esimId);

    expect(sentTo(lpaOf(body))).toHaveLength(2);
    await expect(esim(esimId)).resolves.toMatchObject({ status: 'DELIVERED', deliveredAt });
  });

  it('stops retrying, so stops resending, when the channel refuses for good', async () => {
    const { units } = await marketplaceOrder('LAZADA');
    const body = provider.orderCreatedWebhook(units[0]!.orderNo);
    await deliver(body);
    stubs.LAZADA.failNext(new LazadaError('not a digital item', false));

    await drain();

    expect(sentTo(lpaOf(body))).toHaveLength(1);
    await expect(esim(units[0]!.esimId)).resolves.toMatchObject({ status: 'ISSUED' });
  });

  it('never delivers an eSIM refunded before its delivery ran', async () => {
    const [unit] = await boughtOrder();
    const body = provider.orderCreatedWebhook(unit!.orderNo);
    await deliver(body);
    await prisma.esim.update({ where: { id: unit!.esimId }, data: { status: 'REFUNDED' } });

    await drain();

    expect(sentTo(lpaOf(body))).toEqual([]);
    await expect(esim(unit!.esimId)).resolves.toMatchObject({ status: 'REFUNDED', deliveredAt: null });
  });
});

describe('GET /orders/:orderNo/esims', () => {
  const get = (orderNo: string, email?: string) =>
    request(app.getHttpServer()).get(`/orders/${orderNo}/esims`).query(email === undefined ? {} : { email });

  it("shows the buyer each eSIM's QR code once issued, and hides refunded ones", async () => {
    const [issued, waiting, refunded] = await boughtOrder(3);
    const body = provider.orderCreatedWebhook(issued!.orderNo);
    await deliver(body);
    await deliver(provider.orderCreatedWebhook(refunded!.orderNo));
    await prisma.esim.update({ where: { id: refunded!.esimId }, data: { status: 'REFUNDED' } });

    const response = await get(issued!.externalOrderId, BUYER_EMAIL.toUpperCase()).expect(200);

    expect(response.body).toEqual({
      orderNo: issued!.externalOrderId,
      esims: [
        { id: issued!.esimId, productCode: 'P-1', status: 'ISSUED', iccid: expect.any(String), lpaString: lpaOf(body) },
        { id: waiting!.esimId, productCode: 'P-1', status: 'PURCHASING', iccid: null, lpaString: null },
      ],
    });
  });

  it('needs the email the order was placed with', async () => {
    const [unit] = await boughtOrder();

    await get(unit!.externalOrderId, 'someone@example.com').expect(404);
    await get('W-NONE', BUYER_EMAIL).expect(404);
    await get(unit!.externalOrderId).expect(400);
    await get(unit!.externalOrderId, '').expect(400);
  });

  it('does not show a marketplace order', async () => {
    const { units } = await marketplaceOrder('SHOPEE');

    await get(units[0]!.externalOrderId, BUYER_EMAIL).expect(404);
  });
});

describe('GET /admin/esims', () => {
  const list = (query: string, key = process.env.ADMIN_API_KEY!) =>
    request(app.getHttpServer()).get(`/admin/esims${query}`).set(ADMIN_API_KEY_HEADER, key);

  it('lists failed eSIMs with the provider code and message', async () => {
    const [unit] = await boughtOrder();
    await deliver(provider.orderCreatedWebhook(unit!.orderNo, '5044'));

    const response = await list('?status=FAILED').expect(200);

    expect(response.body).toContainEqual({
      id: unit!.esimId,
      status: 'FAILED',
      channel: 'WEBSITE',
      orderNo: unit!.externalOrderId,
      productCode: 'P-1',
      errorCode: '5044',
      errorMessage: 'failed',
      flaggedReason: null,
      updatedAt: expect.any(String),
    });
    expect(response.body.every((row: { status: string }) => row.status === 'FAILED')).toBe(true);
  });

  it('needs the admin key and a known status', async () => {
    await list('?status=FAILED', 'wrong').expect(401);
    await list('?status=NOPE').expect(400);
    await list('').expect(400);
  });
});
