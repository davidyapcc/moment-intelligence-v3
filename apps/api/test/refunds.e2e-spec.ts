import { getQueueToken } from '@nestjs/bullmq';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import { CHANNEL_REGISTRY, type MarketplaceChannel } from '../src/channels/channel-adapters.js';
import { StubChannel, stubAdapters, type StubPush } from '../src/channels/stub/stub-channel.js';
import type { Channel, EsimStatus } from '../src/generated/prisma/enums.js';
import { MarketplaceOrders } from '../src/orders/marketplace-orders.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { PROVIDER_CLIENT } from '../src/provider/provider-client.js';
import { StubProviderClient, type WebhookBody } from '../src/provider/stub-provider-client.js';
import { OutboxRelay } from '../src/queue/outbox-relay.js';
import { DELIVERIES_QUEUE, ORDERS_QUEUE, PURCHASES_QUEUE } from '../src/queue/outbox.js';
import { MarketplaceReturns } from '../src/refunds/marketplace-returns.js';

const BUYER_EMAIL = 'aina@example.com';
const MARKETPLACES = ['SHOPEE', 'LAZADA'] as const;

const provider = new StubProviderClient(process.env.PROVIDER_WEBHOOK_SECRET!);
const stubs: Record<MarketplaceChannel, StubChannel> = {
  SHOPEE: new StubChannel('SHOPEE', 'shopee-secret'),
  LAZADA: new StubChannel('LAZADA', 'lazada-secret'),
};
const variationIds = new Map<Channel, number>();

let app: INestApplication<App>;
let prisma: PrismaService;
let relay: OutboxRelay;
let queues: Queue[];
let adminKey: string;
let logs: string[];
let orderCount = 0;
let pushTime = 1_000;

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
  adminKey = process.env.ADMIN_API_KEY!;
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

// One product at netPriceUsd 2.00, so it sells at 12.00 on the website (x 1.5 x 4).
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
// Orders and eSIMs
// ---------------------------------------------------------------------------

function esimsOf(channel: Channel, externalOrderId: string) {
  return prisma.esim.findMany({
    where: { orderItem: { order: { channel, externalOrderId } } },
    include: { providerPurchases: { orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
  });
}

const statusesOf = async (channel: Channel, externalOrderId: string) =>
  (await esimsOf(channel, externalOrderId)).map((esim) => esim.status);

/** Places a website order without running its purchases. */
async function placeOrder(quantity = 1) {
  const orderNo = `W-${++orderCount}`;
  await request(app.getHttpServer())
    .post('/orders')
    .send({ orderNo, buyer: { name: 'Aina', email: BUYER_EMAIL }, items: [{ variationId: variationIds.get('WEBSITE'), quantity }] })
    .expect(201);
  return { orderNo, ids: (await esimsOf('WEBSITE', orderNo)).map((esim) => esim.id) };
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

async function marketplaceOrder(channel: MarketplaceChannel, quantity = 1) {
  const order = stubs[channel].addOrder({ lines: [{ sellerSku: 'P-1', quantity, unitPriceMyr: '15.00' }] });
  await app.get(MarketplaceOrders).sync(channel, order.externalOrderId);
  await issue(channel, order.externalOrderId);
  const ids = (await esimsOf(channel, order.externalOrderId)).map((esim) => esim.id);
  return { orderId: order.externalOrderId, lineIds: order.lines[0]!.externalLineIds, ids };
}

function setEsim(id: number, data: { status?: EsimStatus; profileStatus?: string; providerOrderStatus?: string }) {
  return prisma.esim.update({ where: { id }, data });
}

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------

function askRefund(orderNo: string, esimIds: unknown, email: unknown = BUYER_EMAIL) {
  return request(app.getHttpServer()).post(`/orders/${orderNo}/refunds`).send({ email, esimIds });
}

function admin(method: 'get' | 'post' | 'put', path: string) {
  return request(app.getHttpServer())[method](`/admin/${path}`).set(ADMIN_API_KEY_HEADER, adminKey);
}

const approve = (refundId: number, body: object = {}) => admin('post', `refunds/${refundId}/approve`).send(body);
const recordCredit = (itemId: number, creditUsd: unknown) => admin('put', `refund-items/${itemId}/provider-credit`).send({ creditUsd });

async function approvedRefund(orderNo: string, esimIds: number[]) {
  const { body } = await askRefund(orderNo, esimIds).expect(201);
  const approved = await approve(body.refundId).expect(200);
  return approved.body as { id: number; items: { id: number; esimId: number }[] };
}

function refundsOf(channel: Channel, externalOrderId: string) {
  return prisma.refund.findMany({
    where: { order: { channel, externalOrderId } },
    include: { items: { orderBy: { esimId: 'asc' } } },
    orderBy: { id: 'asc' },
  });
}

const refundedEsims = async (channel: Channel, externalOrderId: string) =>
  (await refundsOf(channel, externalOrderId)).flatMap((refund) => refund.items.map((item) => item.esimId));

/** The entries refunds write; income and cost are profit's (profit.e2e-spec.ts). */
async function entriesOf(channel: Channel, externalOrderId: string) {
  const entries = await prisma.settlementEntry.findMany({
    where: { order: { channel, externalOrderId }, kind: { in: ['BUYER_REFUND', 'PROVIDER_CREDIT'] } },
    orderBy: { id: 'asc' },
  });
  return entries.map(({ kind, amount, currency, source, isFinal, esimId }) => ({ kind, amount: amount.toFixed(2), currency, source, isFinal, esimId }));
}

/** The buyer's view: id and whether a QR is shown. */
async function shownEsims(orderNo: string) {
  const { body } = await request(app.getHttpServer()).get(`/orders/${orderNo}/esims?email=${BUYER_EMAIL}`).expect(200);
  return (body.esims as { id: number; lpaString: string | null }[]).map(({ id, lpaString }) => ({ id, hasQr: lpaString !== null }));
}

async function sendPush(channel: MarketplaceChannel, { rawBody, headers }: StubPush): Promise<void> {
  await request(app.getHttpServer())
    .post(`/webhooks/${channel.toLowerCase()}`)
    .set(headers as Record<string, string>)
    .send(rawBody.toString())
    .expect(200);
}

/** The platform pushes the return's current state and the job runs. */
async function pushReturn(channel: MarketplaceChannel, returnId: string): Promise<void> {
  await sendPush(channel, stubs[channel].returnPush(returnId, ++pushTime));
  await drain();
}

const syncReturn = (channel: unknown, externalRefundId: unknown) => admin('post', 'refunds/sync').send({ channel, externalRefundId });
const lastEvent = () => prisma.inboundEvent.findFirstOrThrow({ orderBy: { id: 'desc' } });

// ---------------------------------------------------------------------------
// Website
// ---------------------------------------------------------------------------

describe('website refunds', () => {
  it('before activation: a request changes nothing, approval refunds the buyer in full and hides the eSIM', async () => {
    const { orderNo, ids } = await deliveredOrder();

    const requested = await askRefund(orderNo, ids).expect(201);

    expect(requested.body).toMatchObject({ orderNo, status: 'REQUESTED', esimIds: ids });
    await expect(statusesOf('WEBSITE', orderNo)).resolves.toEqual(['DELIVERED']);
    await expect(entriesOf('WEBSITE', orderNo)).resolves.toEqual([]);

    const approved = await approve(requested.body.refundId).expect(200);

    expect(approved.body).toMatchObject({
      status: 'APPROVED',
      buyerRefundMyr: '12.00',
      items: [{ esimId: ids[0], providerCreditUsd: null, awaitingCredit: true, costUsd: '2.00' }],
    });
    await expect(statusesOf('WEBSITE', orderNo)).resolves.toEqual(['REFUNDED']);
    await expect(shownEsims(orderNo)).resolves.toEqual([]);

    await recordCredit(approved.body.items[0].id, '2.00').expect(200);

    await expect(entriesOf('WEBSITE', orderNo)).resolves.toEqual([
      { kind: 'BUYER_REFUND', amount: '-12.00', currency: 'MYR', source: 'WEBSITE_PAYMENT', isFinal: true, esimId: null },
      { kind: 'PROVIDER_CREDIT', amount: '2.00', currency: 'USD', source: 'ADMIN', isFinal: true, esimId: ids[0] },
    ]);
  });

  it('after use: the buyer gets part back, and a corrected provider credit replaces the first one', async () => {
    const { orderNo, ids } = await deliveredOrder();
    await setEsim(ids[0]!, { profileStatus: 'Enabled', providerOrderStatus: 'INUSE' });
    const { body } = await askRefund(orderNo, ids).expect(201);

    const listed = await admin('get', 'refunds?status=REQUESTED').expect(200);
    expect(listed.body).toContainEqual(expect.objectContaining({ id: body.refundId, items: [expect.objectContaining({ usage: 'IN_USE' })] }));

    const approved = await approve(body.refundId, { buyerRefundMyr: '5.00' }).expect(200);
    const itemId = approved.body.items[0].id as number;
    await recordCredit(itemId, '0.80').expect(200);
    const corrected = await recordCredit(itemId, '0').expect(200);

    expect(corrected.body.items).toEqual([expect.objectContaining({ providerCreditUsd: '0.00', awaitingCredit: false })]);
    await expect(entriesOf('WEBSITE', orderNo)).resolves.toEqual([
      expect.objectContaining({ kind: 'BUYER_REFUND', amount: '-5.00' }),
      expect.objectContaining({ kind: 'PROVIDER_CREDIT', amount: '0.00', esimId: ids[0] }),
    ]);
  });

  it('partial: refunding 1 of 3 leaves the other 2 active and visible', async () => {
    const { orderNo, ids } = await deliveredOrder(3);

    await approvedRefund(orderNo, [ids[1]!]);

    await expect(statusesOf('WEBSITE', orderNo)).resolves.toEqual(['DELIVERED', 'REFUNDED', 'DELIVERED']);
    await expect(shownEsims(orderNo)).resolves.toEqual([{ id: ids[0], hasQr: true }, { id: ids[2], hasQr: true }]);
    await expect(entriesOf('WEBSITE', orderNo)).resolves.toEqual([expect.objectContaining({ amount: '-12.00' })]);
  });

  it('answers 404 alike for a wrong email, an unknown order and an eSIM of another order', async () => {
    const [mine, theirs] = [await placeOrder(), await placeOrder()];

    const responses = [
      await askRefund(mine.orderNo, mine.ids, 'other@example.com').expect(404),
      await askRefund('W-NONE', mine.ids).expect(404),
      await askRefund(mine.orderNo, theirs.ids).expect(404),
      await askRefund(mine.orderNo, [...mine.ids, 999_999]).expect(404),
    ];

    expect(new Set(responses.map((response) => response.body.message)).size).toBe(1);
    await expect(refundsOf('WEBSITE', mine.orderNo)).resolves.toEqual([]);
  });

  it('accepts the email in any letter case', async () => {
    const { orderNo, ids } = await placeOrder();

    await askRefund(orderNo, ids, BUYER_EMAIL.toUpperCase()).expect(201);
  });

  it.each([
    ['no eSIMs', []],
    ['the same eSIM twice', [1, 1]],
    ['ids that are not numbers', ['1']],
    ['no list', undefined],
  ])('refuses %s (400)', async (_case, esimIds) => {
    const { orderNo } = await placeOrder();

    await askRefund(orderNo, esimIds).expect(400);
  });

  it('refuses an eSIM already in a live refund or refunded (409), and frees it when rejected', async () => {
    const { orderNo, ids } = await placeOrder(2);
    const first = await askRefund(orderNo, [ids[0]!]).expect(201);
    await askRefund(orderNo, ids).expect(409);

    await admin('post', `refunds/${first.body.refundId}/reject`).expect(200);
    await expect(statusesOf('WEBSITE', orderNo)).resolves.toEqual(['PENDING', 'PENDING']);

    await approvedRefund(orderNo, [ids[0]!]);
    await askRefund(orderNo, [ids[0]!]).expect(409);
    await expect(refundsOf('WEBSITE', orderNo)).resolves.toHaveLength(2);
  });

  it('creates one refund when the same request arrives twice at once', async () => {
    const { orderNo, ids } = await placeOrder();

    const responses = await Promise.all([askRefund(orderNo, ids), askRefund(orderNo, ids)]);

    expect(responses.map((response) => response.status).toSorted()).toEqual([201, 409]);
  });

  it('decides each request once, never above what was paid, only with the admin key', async () => {
    const { orderNo, ids } = await placeOrder();
    const { body } = await askRefund(orderNo, ids).expect(201);
    const id = body.refundId as number;

    await request(app.getHttpServer()).post(`/admin/refunds/${id}/approve`).expect(401);
    await approve(id, { buyerRefundMyr: '12.01' }).expect(422);
    await approve(id, { buyerRefundMyr: '-1' }).expect(400);
    await approve(999_999).expect(404);
    await approve(id).expect(200);
    await approve(id).expect(409);
    await admin('post', `refunds/${id}/reject`).expect(409);

    await expect(entriesOf('WEBSITE', orderNo)).resolves.toHaveLength(1);
  });

  it('approved refund stops a purchase that has not started', async () => {
    const { orderNo, ids } = await placeOrder();
    const calls = vi.spyOn(provider, 'createOrder');
    await approvedRefund(orderNo, ids);

    await drain();

    expect(calls).not.toHaveBeenCalled();
    const [esim] = await esimsOf('WEBSITE', orderNo);
    expect(esim).toMatchObject({ status: 'REFUNDED', providerPurchases: [] });
  });

  it('a late provider webhook after the refund stores the eSIM, never delivers or shows it, and flags it', async () => {
    const { orderNo, ids } = await placeOrder();
    await drain();
    const [bought] = await esimsOf('WEBSITE', orderNo);
    const refund = await approvedRefund(orderNo, ids);
    await recordCredit(refund.items[0]!.id, '1.00').expect(409);

    await providerWebhook(provider.orderCreatedWebhook(bought!.providerPurchases[0]!.orderNo!));
    await drain();

    const [esim] = await esimsOf('WEBSITE', orderNo);
    expect(esim).toMatchObject({ status: 'REFUNDED', iccid: expect.any(String), flaggedReason: expect.stringContaining('refunded') });
    expect(logs.filter((line) => line.startsWith('Stub') && line.includes(esim!.lpaString!))).toEqual([]);
    await expect(shownEsims(orderNo)).resolves.toEqual([]);
    const awaiting = await admin('get', 'refunds?awaitingCredit=true').expect(200);
    expect(awaiting.body.map((row: { id: number }) => row.id)).toContain(refund.id);
    await recordCredit(refund.items[0]!.id, '2.00').expect(200);
  });

  it('a delivery already queued when the refund is approved sends nothing', async () => {
    const { orderNo, ids } = await placeOrder();
    await drain();
    const [bought] = await esimsOf('WEBSITE', orderNo);
    await providerWebhook(provider.orderCreatedWebhook(bought!.providerPurchases[0]!.orderNo!));
    await approvedRefund(orderNo, ids);

    await drain();

    await expect(statusesOf('WEBSITE', orderNo)).resolves.toEqual(['REFUNDED']);
    expect(logs.filter((line) => line.startsWith('Stub email') && line.includes(orderNo))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Marketplaces
// ---------------------------------------------------------------------------

describe.each(MARKETPLACES)('%s returns', (channel) => {
  const stub = stubs[channel];
  const oneUnit = { lines: [{ sellerSku: 'P-1', quantity: 1 }] };

  it('before activation, partial: nothing changes while requested; approval refunds 1 of 3', async () => {
    const { orderId } = await marketplaceOrder(channel, 3);
    const ret = stub.addReturn(orderId, oneUnit);

    await pushReturn(channel, ret.externalReturnId);

    const [requested] = await refundsOf(channel, orderId);
    expect(requested).toMatchObject({ status: 'REQUESTED', externalRefundId: ret.externalReturnId, items: [{ status: 'REQUESTED' }] });
    expect(requested!.buyerRefundMyr.toFixed(2)).toBe('15.00');
    await expect(statusesOf(channel, orderId)).resolves.toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED']);
    await expect(lastEvent()).resolves.toMatchObject({ processedAt: expect.any(Date), error: null });

    stub.setReturnState(ret.externalReturnId, 'APPROVED');
    await pushReturn(channel, ret.externalReturnId);

    const [approved] = await refundsOf(channel, orderId);
    expect(approved).toMatchObject({ status: 'APPROVED', items: [{ status: 'APPROVED', esimId: requested!.items[0]!.esimId }] });
    expect((await statusesOf(channel, orderId)).toSorted()).toEqual(['DELIVERED', 'DELIVERED', 'REFUNDED']);
    // The marketplace's own settlement reports the buyer refund.
    await expect(entriesOf(channel, orderId)).resolves.toEqual([]);
    await recordCredit(approved!.items[0]!.id, '2.00').expect(200);
    await expect(entriesOf(channel, orderId)).resolves.toEqual([expect.objectContaining({ kind: 'PROVIDER_CREDIT', amount: '2.00' })]);
  });

  it('after use: the refund of installed eSIMs is listed as in use and takes a part credit', async () => {
    const { orderId, ids } = await marketplaceOrder(channel);
    await setEsim(ids[0]!, { profileStatus: 'Installed' });
    const ret = stub.addReturn(orderId, { state: 'APPROVED' });

    await pushReturn(channel, ret.externalReturnId);

    const { body } = await admin('get', 'refunds?status=APPROVED&awaitingCredit=true').expect(200);
    const listed = body.find((row: { externalRefundId: string }) => row.externalRefundId === ret.externalReturnId);
    expect(listed.items).toEqual([expect.objectContaining({ esimId: ids[0], usage: 'IN_USE', esimStatus: 'REFUNDED' })]);
    await recordCredit(listed.items[0].id, '0.50').expect(200);
    const after = await admin('get', 'refunds?awaitingCredit=true').expect(200);
    expect(after.body.map((row: { id: number }) => row.id)).not.toContain(listed.id);
  });

  it('makes one refund however often the callback is repeated', async () => {
    const { orderId } = await marketplaceOrder(channel, 2);
    const ret = stub.addReturn(orderId, oneUnit);
    const push = stub.returnPush(ret.externalReturnId, ++pushTime);
    const before = await prisma.inboundEvent.count();

    await sendPush(channel, push);
    await sendPush(channel, push);
    await expect(prisma.outboxMessage.count({ where: { status: 'PENDING' } })).resolves.toBe(1);
    await drain();
    await pushReturn(channel, ret.externalReturnId);
    stub.setReturnState(ret.externalReturnId, 'APPROVED');
    await Promise.all([syncReturn(channel, ret.externalReturnId).expect(200), syncReturn(channel, ret.externalReturnId).expect(200)]);

    await expect(prisma.inboundEvent.count()).resolves.toBe(before + 2);
    await expect(refundsOf(channel, orderId)).resolves.toEqual([expect.objectContaining({ status: 'APPROVED' })]);
    await expect(refundedEsims(channel, orderId)).resolves.toHaveLength(1);
  });

  it('keeps an approved refund whatever the platform says later, and logs it', async () => {
    const { orderId } = await marketplaceOrder(channel);
    const ret = stub.addReturn(orderId, { state: 'APPROVED' });
    await pushReturn(channel, ret.externalReturnId);

    stub.setReturnState(ret.externalReturnId, 'REJECTED');
    await pushReturn(channel, ret.externalReturnId);

    await expect(refundsOf(channel, orderId)).resolves.toEqual([expect.objectContaining({ status: 'APPROVED' })]);
    await expect(statusesOf(channel, orderId)).resolves.toEqual(['REFUNDED']);
    expect(logs).toContainEqual(expect.stringContaining('ignored'));
  });

  it('a rejected return leaves the eSIM, which a later return can refund', async () => {
    const { orderId } = await marketplaceOrder(channel);
    const first = stub.addReturn(orderId);
    await pushReturn(channel, first.externalReturnId);
    stub.setReturnState(first.externalReturnId, 'REJECTED');
    await pushReturn(channel, first.externalReturnId);
    await expect(statusesOf(channel, orderId)).resolves.toEqual(['DELIVERED']);

    const second = stub.addReturn(orderId, { state: 'APPROVED' });
    await pushReturn(channel, second.externalReturnId);

    await expect(refundsOf(channel, orderId)).resolves.toEqual([
      expect.objectContaining({ status: 'REJECTED' }),
      expect.objectContaining({ status: 'APPROVED' }),
    ]);
    await expect(statusesOf(channel, orderId)).resolves.toEqual(['REFUNDED']);
  });

  it('records an error and no refund for a return that cannot be matched, without retrying', async () => {
    const { orderId } = await marketplaceOrder(channel);
    const first = stub.addReturn(orderId, { state: 'APPROVED' });
    await pushReturn(channel, first.externalReturnId);
    // The only eSIM is refunded already.
    const second = stub.addReturn(orderId);

    await pushReturn(channel, second.externalReturnId);

    await expect(refundsOf(channel, orderId)).resolves.toHaveLength(1);
    await expect(lastEvent()).resolves.toMatchObject({ processedAt: null, error: expect.stringContaining(second.externalReturnId) });
    expect(logs).toContainEqual(expect.stringContaining(second.externalReturnId));
    await syncReturn(channel, second.externalReturnId).expect(422);
  });

  it('retries a return whose unit an undecided return still holds, and records it once that one is rejected', async () => {
    const { orderId } = await marketplaceOrder(channel);
    const first = stub.addReturn(orderId);
    await pushReturn(channel, first.externalReturnId);
    // The platform rejected the first and approved a second; the second reaches us first.
    const second = stub.addReturn(orderId, { state: 'APPROVED' });
    await sendPush(channel, stub.returnPush(second.externalReturnId, ++pushTime));
    const job = { channel, externalRefundId: second.externalReturnId, inboundEventId: (await lastEvent()).id };
    await prisma.outboxMessage.deleteMany();
    await expect(app.get(MarketplaceReturns).handlePush(job)).rejects.toThrow(second.externalReturnId);

    stub.setReturnState(first.externalReturnId, 'REJECTED');
    await pushReturn(channel, first.externalReturnId);
    await app.get(MarketplaceReturns).handlePush(job);

    await expect(statusesOf(channel, orderId)).resolves.toEqual(['REFUNDED']);
    await expect(refundsOf(channel, orderId)).resolves.toHaveLength(2);
  });

  it('fails a return whose order is not stored, so the job retries it', async () => {
    const order = stub.addOrder({ lines: [{ sellerSku: 'P-1', quantity: 1, unitPriceMyr: '15.00' }] });
    const ret = stub.addReturn(order.externalOrderId, { state: 'APPROVED' });
    await sendPush(channel, stub.returnPush(ret.externalReturnId, ++pushTime));
    const event = await lastEvent();
    const job = { channel, externalRefundId: ret.externalReturnId, inboundEventId: event.id };
    await prisma.outboxMessage.deleteMany();

    await expect(app.get(MarketplaceReturns).handlePush(job)).rejects.toThrow('not stored');
    await expect(lastEvent()).resolves.toMatchObject({ processedAt: null, error: expect.stringContaining('not stored') });
    await syncReturn(channel, ret.externalReturnId).expect(409);

    await app.get(MarketplaceOrders).sync(channel, order.externalOrderId);
    await app.get(MarketplaceReturns).handlePush(job);

    await expect(lastEvent()).resolves.toMatchObject({ processedAt: expect.any(Date), error: null });
    await expect(refundsOf(channel, order.externalOrderId)).resolves.toHaveLength(1);
  });
});

describe('Shopee: which eSIMs a return covers', () => {
  const stub = stubs.SHOPEE;

  /** A return of `quantity` units of the order, as Shopee would report it now. */
  function returnOf(orderId: string, externalReturnId: string, quantity: number) {
    return vi.spyOn(stub, 'fetchReturn').mockResolvedValue({
      externalReturnId,
      externalOrderId: orderId,
      rawStatus: 'REQUESTED',
      state: 'REQUESTED',
      buyerRefundMyr: (15 * quantity).toFixed(2),
      lines: [{ sellerSku: 'P-1', externalSkuId: null, quantity, refundMyr: (15 * quantity).toFixed(2), externalLineIds: [] }],
    });
  }

  it('takes the least used first and keeps its picks, changing them only with the quantity', async () => {
    const { orderId, ids } = await marketplaceOrder('SHOPEE', 4);
    const [installed, notInstalled, issued, failed] = ids as [number, number, number, number];
    await setEsim(installed, { profileStatus: 'Installed' });
    await setEsim(issued, { status: 'ISSUED' });
    await setEsim(failed, { status: 'FAILED' });
    const picked = () => refundedEsims('SHOPEE', orderId);

    returnOf(orderId, 'SHOPEE-R-PICK', 1);
    await syncReturn('SHOPEE', 'SHOPEE-R-PICK').expect(200);
    await expect(picked()).resolves.toEqual([failed]);

    returnOf(orderId, 'SHOPEE-R-PICK', 3);
    await syncReturn('SHOPEE', 'SHOPEE-R-PICK').expect(200);
    await expect(picked()).resolves.toEqual([notInstalled, issued, failed]);

    // The picks do not move when usage does.
    await setEsim(failed, { status: 'DELIVERED', providerOrderStatus: 'INUSE' });
    await syncReturn('SHOPEE', 'SHOPEE-R-PICK').expect(200);
    await expect(picked()).resolves.toEqual([notInstalled, issued, failed]);

    // Fewer units: the most used of the picks goes first.
    returnOf(orderId, 'SHOPEE-R-PICK', 2);
    await syncReturn('SHOPEE', 'SHOPEE-R-PICK').expect(200);
    await expect(picked()).resolves.toEqual([notInstalled, issued]);
  });

  it('refuses more units than are left, leaving the refund as it was', async () => {
    const { orderId, ids } = await marketplaceOrder('SHOPEE', 2);
    returnOf(orderId, 'SHOPEE-R-MANY', 1);
    await syncReturn('SHOPEE', 'SHOPEE-R-MANY').expect(200);

    returnOf(orderId, 'SHOPEE-R-MANY', 3);
    await syncReturn('SHOPEE', 'SHOPEE-R-MANY').expect(422);

    await expect(refundedEsims('SHOPEE', orderId)).resolves.toEqual([ids[0]]);
  });
});

describe('Lazada: units named by line id', () => {
  const stub = stubs.LAZADA;

  it('refunds the named units, and a rejected unit drops out while requested', async () => {
    const { orderId, ids, lineIds } = await marketplaceOrder('LAZADA', 3);
    const returnOf = (lines: string[], state: 'REQUESTED' | 'APPROVED') =>
      vi.spyOn(stub, 'fetchReturn').mockResolvedValue({
        externalReturnId: 'LAZADA-R-DROP',
        externalOrderId: orderId,
        rawStatus: state,
        state,
        buyerRefundMyr: (15 * lines.length).toFixed(2),
        lines: [{ sellerSku: 'P-1', externalSkuId: null, quantity: lines.length, refundMyr: '15.00', externalLineIds: lines }],
      });

    returnOf([lineIds[2]!, lineIds[0]!], 'REQUESTED');
    await syncReturn('LAZADA', 'LAZADA-R-DROP').expect(200);
    await expect(refundedEsims('LAZADA', orderId)).resolves.toEqual([ids[0], ids[2]]);

    returnOf([lineIds[2]!], 'APPROVED');
    await syncReturn('LAZADA', 'LAZADA-R-DROP').expect(200);

    await expect(refundedEsims('LAZADA', orderId)).resolves.toEqual([ids[2]]);
    await expect(statusesOf('LAZADA', orderId)).resolves.toEqual(['DELIVERED', 'DELIVERED', 'REFUNDED']);
    const [refund] = await refundsOf('LAZADA', orderId);
    expect(refund!.buyerRefundMyr.toFixed(2)).toBe('15.00');
  });

  it('a cancelled order is refunded once, by its reverse order alone', async () => {
    const { orderId } = await marketplaceOrder('LAZADA');
    stub.setOrderState(orderId, 'CANCELLED');
    await app.get(MarketplaceOrders).sync('LAZADA', orderId);
    await expect(refundsOf('LAZADA', orderId)).resolves.toEqual([]);

    const ret = stub.addReturn(orderId, { state: 'APPROVED' });
    await pushReturn('LAZADA', ret.externalReturnId);
    await app.get(MarketplaceOrders).sync('LAZADA', orderId);

    await expect(refundsOf('LAZADA', orderId)).resolves.toHaveLength(1);
  });
});

describe('Shopee cancellation after READY', () => {
  const stub = stubs.SHOPEE;
  const cancel = async (orderId: string) => {
    stub.setOrderState(orderId, 'CANCELLED');
    await sendPush('SHOPEE', stub.orderPush(orderId, ++pushTime));
    await drain();
  };

  it('records one approved refund of every eSIM, however often the order is seen', async () => {
    const { orderId } = await marketplaceOrder('SHOPEE', 2);

    await cancel(orderId);
    await cancel(orderId);
    await app.get(MarketplaceOrders).poll();

    const refunds = await refundsOf('SHOPEE', orderId);
    expect(refunds).toEqual([expect.objectContaining({ externalRefundId: `CANCEL-${orderId}`, status: 'APPROVED' })]);
    expect(refunds[0]!.buyerRefundMyr.toFixed(2)).toBe('30.00');
    expect(refunds[0]!.items).toHaveLength(2);
    await expect(statusesOf('SHOPEE', orderId)).resolves.toEqual(['REFUNDED', 'REFUNDED']);
  });

  it('leaves out what is refunded already and takes over what a pending return holds', async () => {
    const { orderId } = await marketplaceOrder('SHOPEE', 3);
    const done = stub.addReturn(orderId, { state: 'APPROVED', lines: [{ sellerSku: 'P-1', quantity: 1 }] });
    await pushReturn('SHOPEE', done.externalReturnId);
    const pending = stub.addReturn(orderId, { lines: [{ sellerSku: 'P-1', quantity: 1 }] });
    await pushReturn('SHOPEE', pending.externalReturnId);

    await cancel(orderId);

    const refunds = await refundsOf('SHOPEE', orderId);
    expect(refunds.map(({ status, items, buyerRefundMyr }) => [status, items.length, buyerRefundMyr.toFixed(2)])).toEqual([
      ['APPROVED', 1, '15.00'],
      ['REJECTED', 0, '15.00'],
      ['APPROVED', 2, '30.00'],
    ]);
    await expect(statusesOf('SHOPEE', orderId)).resolves.toEqual(['REFUNDED', 'REFUNDED', 'REFUNDED']);
  });

  it('buys nothing more for eSIMs not yet bought', async () => {
    const order = stub.addOrder({ lines: [{ sellerSku: 'P-1', quantity: 1, unitPriceMyr: '15.00' }] });
    await app.get(MarketplaceOrders).sync('SHOPEE', order.externalOrderId);
    stub.setOrderState(order.externalOrderId, 'CANCELLED');
    await app.get(MarketplaceOrders).sync('SHOPEE', order.externalOrderId);
    const calls = vi.spyOn(provider, 'createOrder');

    await drain();

    expect(calls).not.toHaveBeenCalled();
    await expect(statusesOf('SHOPEE', order.externalOrderId)).resolves.toEqual(['REFUNDED']);
  });
});

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

describe('admin refund routes', () => {
  it('take a provider credit of 0 up to the cost, on approved refunds only', async () => {
    const { orderNo, ids } = await deliveredOrder();
    const { body } = await askRefund(orderNo, ids).expect(201);
    const listed = await admin('get', 'refunds?status=REQUESTED').expect(200);
    const itemId = listed.body.find((row: { id: number }) => row.id === body.refundId).items[0].id as number;

    await recordCredit(itemId, '1.00').expect(409);
    await approve(body.refundId).expect(200);
    await recordCredit(itemId, '-0.01').expect(400);
    await recordCredit(itemId, '1.234').expect(400);
    await recordCredit(itemId, 1).expect(400);
    await recordCredit(itemId, '2.01').expect(422);
    await recordCredit(999_999, '1.00').expect(404);
    await request(app.getHttpServer()).put(`/admin/refund-items/${itemId}/provider-credit`).send({ creditUsd: '1.00' }).expect(401);
    await Promise.all([recordCredit(itemId, '2.00').expect(200), recordCredit(itemId, '2.00').expect(200)]);

    await expect(prisma.settlementEntry.count({ where: { kind: 'PROVIDER_CREDIT', esimId: ids[0] } })).resolves.toBe(1);
  });

  it('check their input and need the admin key', async () => {
    await admin('get', 'refunds?status=NOPE').expect(400);
    await request(app.getHttpServer()).get('/admin/refunds').expect(401);
    await request(app.getHttpServer()).post('/admin/refunds/sync').send({ channel: 'SHOPEE', externalRefundId: 'x' }).expect(401);
    await syncReturn('WEBSITE', 'x').expect(400);
    await syncReturn('SHOPEE', '').expect(400);
    await syncReturn('SHOPEE', 'UNKNOWN').expect(502);
  });

  it('decide website refunds only', async () => {
    const { orderId } = await marketplaceOrder('SHOPEE');
    const ret = stubs.SHOPEE.addReturn(orderId);
    const synced = await syncReturn('SHOPEE', ret.externalReturnId).expect(200);

    await approve(synced.body.id).expect(409);
    await admin('post', `refunds/${synced.body.id}/reject`).expect(409);
  });
});
