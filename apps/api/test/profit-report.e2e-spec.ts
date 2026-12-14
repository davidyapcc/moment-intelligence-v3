import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import type { Channel, EsimStatus } from '../src/generated/prisma/enums.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { profitReport, reportQuerySchema } from '../src/profit/profit-report.js';

// The ledger is written directly here: what writes it is covered by profit.e2e-spec.ts and refunds.e2e-spec.ts.

let app: INestApplication<App>;
let prisma: PrismaService;
const variationIds = new Map<string, number>();
let orderCount = 0;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  prisma = app.get(PrismaService);

  for (const destination of ['TH', 'HK|MO']) {
    const product = await prisma.providerProduct.create({
      data: { productCode: destination, name: destination, type: 'DAY_PASS', countryGroup: destination, dataPerDayMb: 1024, days: 7, netPriceUsd: '2.00', lastSyncedAt: new Date() },
    });
    for (const channel of ['WEBSITE', 'SHOPEE'] as const) {
      const listing = await prisma.listing.create({ data: { channel, title: `${channel} ${destination}`, tierNames: ['Data'] } });
      const variation = await prisma.variation.create({
        data: { listingId: listing.id, channel, providerProductId: product.id, tierValues: ['1GB/Day'] },
      });
      variationIds.set(`${channel} ${destination}`, variation.id);
    }
  }
});

afterAll(async () => {
  await app.close();
});

interface Line {
  destination: string;
  unitPriceMyr: string;
  esims: { status: EsimStatus; iccid: string | null }[];
}

/** A stored order with its eSIMs; returns their ids in line order. */
async function storeOrder(channel: Channel, placedAt: string, lines: Line[]) {
  orderCount += 1;
  const order = await prisma.order.create({
    data: {
      channel,
      externalOrderId: `R-${orderCount}`,
      fxRateUsdMyr: '4',
      placedAt: new Date(placedAt),
      items: {
        create: lines.map(({ destination, unitPriceMyr, esims }) => ({
          variationId: variationIds.get(`${channel} ${destination}`)!,
          quantity: esims.length,
          unitPriceMyr,
          esims: { create: esims.map((esim) => ({ ...esim, costUsd: '2.00' })) },
        })),
      },
    },
    include: { items: { orderBy: { id: 'asc' }, include: { esims: { orderBy: { id: 'asc' } } } } },
  });
  return { orderId: order.id, esimIds: order.items.flatMap((item) => item.esims.map((esim) => esim.id)) };
}

const delivered = (iccid: string) => ({ status: 'DELIVERED' as const, iccid });

const entry = (orderId: number, kind: 'CHANNEL_INCOME' | 'FEE' | 'BUYER_REFUND', amount: string, isFinal = true) =>
  prisma.settlementEntry.create({ data: { orderId, kind, amount, currency: 'MYR', source: 'WEBSITE_PAYMENT', isFinal } });

const eSimEntry = (orderId: number, esimId: number, kind: 'ESIM_COST' | 'PROVIDER_CREDIT', amount: string) =>
  prisma.settlementEntry.create({ data: { orderId, esimId, kind, amount, currency: 'USD', source: 'ADMIN', isFinal: true } });

const report = (query = '') =>
  request(app.getHttpServer()).get(`/admin/reports/profit${query}`).set(ADMIN_API_KEY_HEADER, process.env.ADMIN_API_KEY!);

describe('GET /admin/reports/profit', () => {
  beforeAll(async () => {
    // 1 February in Malaysia: one order in two destinations, with one Hong Kong eSIM refunded and credited.
    const mixed = await storeOrder('WEBSITE', '2026-01-31T16:00:00Z', [
      { destination: 'TH', unitPriceMyr: '10.00', esims: [delivered('a')] },
      { destination: 'HK|MO', unitPriceMyr: '10.00', esims: [delivered('b'), { status: 'REFUNDED', iccid: 'c' }] },
    ]);
    await entry(mixed.orderId, 'CHANNEL_INCOME', '30.00');
    await entry(mixed.orderId, 'BUYER_REFUND', '-10.00');
    for (const esimId of mixed.esimIds) await eSimEntry(mixed.orderId, esimId, 'ESIM_COST', '-2.00');
    await eSimEntry(mixed.orderId, mixed.esimIds[2]!, 'PROVIDER_CREDIT', '1.50');
    await prisma.refund.create({
      data: {
        channel: 'WEBSITE',
        orderId: mixed.orderId,
        status: 'APPROVED',
        buyerRefundMyr: '10.00',
        items: { create: [{ esimId: mixed.esimIds[2]!, providerCreditUsd: '1.50' }] },
      },
    });

    // Still 1 February: a Shopee estimate, nothing bought yet.
    const estimate = await storeOrder('SHOPEE', '2026-02-01T15:59:59Z', [
      { destination: 'TH', unitPriceMyr: '15.00', esims: [{ status: 'PENDING', iccid: null }] },
    ]);
    await entry(estimate.orderId, 'CHANNEL_INCOME', '15.00', false);

    // 2 February.
    const nextDay = await storeOrder('WEBSITE', '2026-02-01T16:00:00Z', [
      { destination: 'TH', unitPriceMyr: '12.00', esims: [delivered('d')] },
    ]);
    await entry(nextDay.orderId, 'CHANNEL_INCOME', '12.00');
  });

  const noMoney = { CHANNEL_INCOME: '0.00', ESIM_COST: '0.00', BUYER_REFUND: '0.00', PROVIDER_CREDIT: '0.00', FEE: '0.00' };

  it('rows profit and refund rate by Malaysian day, channel and destination', async () => {
    const response = await report('?from=2026-02-01&to=2026-02-01').expect(200);

    expect(response.body).toEqual({
      rows: [
        {
          day: '2026-02-01',
          channel: 'SHOPEE',
          destination: 'TH',
          orders: 1,
          notFinalOrders: 1,
          totals: { ...noMoney, CHANNEL_INCOME: '15.00' },
          profitMyr: '15.00',
          esimsBought: 0,
          esimsRefunded: 0,
          refundRate: null,
        },
        {
          day: '2026-02-01',
          channel: 'WEBSITE',
          destination: 'HK|MO',
          orders: 1,
          notFinalOrders: 0,
          // Two thirds of the income, both eSIMs' costs, and the whole refund and credit of its refunded eSIM.
          totals: { ...noMoney, CHANNEL_INCOME: '20.00', BUYER_REFUND: '-10.00', ESIM_COST: '-16.00', PROVIDER_CREDIT: '6.00' },
          profitMyr: '0.00',
          esimsBought: 2,
          esimsRefunded: 1,
          refundRate: 0.5,
        },
        {
          day: '2026-02-01',
          channel: 'WEBSITE',
          destination: 'TH',
          orders: 1,
          notFinalOrders: 0,
          totals: { ...noMoney, CHANNEL_INCOME: '10.00', ESIM_COST: '-8.00' },
          profitMyr: '2.00',
          esimsBought: 1,
          esimsRefunded: 0,
          refundRate: 0,
        },
      ],
    });
  });

  it('narrows by day and channel, with open ends', async () => {
    const days = async (query: string) =>
      (await report(query).expect(200)).body.rows.map((row: { day: string; channel: string }) => `${row.day} ${row.channel}`);

    expect(await days('?from=2026-02-02')).toEqual(['2026-02-02 WEBSITE']);
    expect(await days('?to=2026-02-01&channel=SHOPEE')).toEqual(['2026-02-01 SHOPEE']);
    expect(await days('?from=2026-03-01')).toEqual([]);
  });

  it('gives the rows pnpm report:profit prints', async () => {
    const response = await report('?from=2026-02-01&channel=WEBSITE').expect(200);
    const printed = await profitReport(prisma, reportQuerySchema.parse({ from: '2026-02-01', channel: 'WEBSITE' }));

    expect(response.body.rows).toEqual(printed);
  });

  it('adds up to the profit of the orders one by one', async () => {
    const orders = await request(app.getHttpServer())
      .get('/admin/orders/profit')
      .set(ADMIN_API_KEY_HEADER, process.env.ADMIN_API_KEY!)
      .expect(200);
    const rows = (await report().expect(200)).body.rows;
    const cents = (list: { profitMyr: string }[]) => list.reduce((total, { profitMyr }) => total + Math.round(Number(profitMyr) * 100), 0);

    expect(cents(rows)).toBe(cents(orders.body.orders));
  });

  it('refuses a malformed query and a missing key', async () => {
    for (const query of ['?from=2026-02-30', '?to=yesterday', '?channel=AMAZON']) await report(query).expect(400);
    await request(app.getHttpServer()).get('/admin/reports/profit').expect(401);
  });
});
