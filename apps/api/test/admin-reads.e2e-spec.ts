import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import type { Channel } from '../src/generated/prisma/enums.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/** The read routes behind the admin app (ADR 0018): stored data only. */

let app: INestApplication<App>;
let prisma: PrismaService;
let websiteListingId: number;
let shopeeListingId: number;
let websiteOrderId: number;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  prisma = app.get(PrismaService);
  await seed();
});

afterAll(async () => {
  await app.close();
});

// netPriceUsd 2.00 and 5.00 sell at 12.00 and 30.00 by default (x 1.5 x 4).
async function seed(): Promise<void> {
  const [small, big] = await Promise.all(
    (['2.00', '5.00'] as const).map((netPriceUsd, index) =>
      prisma.providerProduct.create({
        data: { productCode: `P-${index + 1}`, name: `P-${index + 1}`, type: 'DAY_PASS', countryGroup: 'CN', dataPerDayMb: 1024 * (index + 1), days: 7, netPriceUsd, lastSyncedAt: new Date() },
      }),
    ),
  );
  const listing = async (channel: Channel) => (await prisma.listing.create({ data: { channel, title: `${channel} China`, tierNames: ['Data'] } })).id;
  websiteListingId = await listing('WEBSITE');
  shopeeListingId = await listing('SHOPEE');
  const variation = (listingId: number, channel: Channel, providerProductId: number, value: string, extra: object = {}) =>
    prisma.variation.create({ data: { listingId, channel, providerProductId, tierValues: [value], ...extra } });
  const first = await variation(websiteListingId, 'WEBSITE', small!.id, '1GB/Day');
  await variation(websiteListingId, 'WEBSITE', big!.id, '2GB/Day', { overridePriceMyr: '28.00' });
  await variation(shopeeListingId, 'SHOPEE', small!.id, '1GB/Day', { priceSyncStatus: 'FAILED', priceSyncError: 'item is banned', pushedPriceMyr: '11.00' });

  const order = (channel: Channel, externalOrderId: string, placedAt: string) =>
    prisma.order.create({
      data: {
        channel,
        externalOrderId,
        buyerName: 'Aina',
        buyerEmail: 'aina@example.com',
        fxRateUsdMyr: '4',
        placedAt: new Date(placedAt),
        items: {
          create: {
            variationId: first.id,
            quantity: 1,
            unitPriceMyr: '12.00',
            esims: { create: { costUsd: '2.00' } },
          },
        },
      },
      include: { items: { include: { esims: true } } },
    });
  // 23:30 UTC on the 1st is already the 2nd in Malaysia.
  const website = await order('WEBSITE', 'W-1', '2026-12-01T23:30:00Z');
  await order('SHOPEE', 'S-1', '2026-12-03T04:00:00Z');
  await order('WEBSITE', 'W-2', '2026-12-04T04:00:00Z');
  websiteOrderId = website.id;
  const esimId = website.items[0]!.esims[0]!.id;
  await prisma.esim.update({ where: { id: esimId }, data: { status: 'FAILED', lpaString: 'LPA:1$secret' } });
  await prisma.providerPurchase.create({
    data: { esimId, idempotencyKey: 'key-1', channelOrderNo: 'W-1-1', status: 'FAILED', errorCode: '5044', errorMessage: 'no card available' },
  });
}

const get = (path: string) => request(app.getHttpServer()).get(`/admin/${path}`).set(ADMIN_API_KEY_HEADER, process.env.ADMIN_API_KEY!);

test.each(['listings', 'listings/1/variations', 'orders', 'orders/1', 'pricing-config'])('GET /admin/%s needs the admin key', async (path) => {
  await request(app.getHttpServer()).get(`/admin/${path}`).expect(401);
});

it('GET /admin/pricing-config shows the current markup and rate', async () => {
  const { body } = await get('pricing-config').expect(200);

  expect(body).toEqual({ markup: '1.5', fxRateUsdMyr: '4' });
});

describe('GET /admin/listings', () => {
  it('lists each listing with its tiers, variation count, price range and ratio', async () => {
    const { body } = await get('listings?channel=WEBSITE').expect(200);

    expect(body).toEqual([
      {
        id: websiteListingId,
        channel: 'WEBSITE',
        title: 'WEBSITE China',
        tiers: [{ name: 'Data', values: ['1GB/Day', '2GB/Day'] }],
        variationCount: 2,
        minPriceMyr: '12.00',
        maxPriceMyr: '28.00',
        priceRatio: '2.33',
        publishStatus: 'UNPUBLISHED',
        publishError: null,
        flaggedReason: null,
      },
    ]);
  });

  it('lists every channel without a filter and refuses a mistyped one', async () => {
    const { body } = await get('listings').expect(200);

    expect(body.map((listing: { id: number }) => listing.id)).toEqual([websiteListingId, shopeeListingId]);
    await get('listings?chanel=WEBSITE').expect(400);
    await get('listings?channel=EBAY').expect(400);
  });
});

describe('GET /admin/listings/:id/variations', () => {
  it('shows default and override price with the push status', async () => {
    const { body } = await get(`listings/${shopeeListingId}/variations`).expect(200);

    expect(body).toMatchObject({ id: shopeeListingId, channel: 'SHOPEE', title: 'SHOPEE China', tierNames: ['Data'] });
    expect(body.variations).toEqual([
      {
        id: expect.any(Number),
        productCode: 'P-1',
        tierValues: ['1GB/Day'],
        defaultPriceMyr: '12.00',
        overridePriceMyr: null,
        priceMyr: '12.00',
        priceSyncStatus: 'FAILED',
        priceSyncError: 'item is banned',
        pushedPriceMyr: '11.00',
      },
    ]);

    const website = await get(`listings/${websiteListingId}/variations`).expect(200);
    expect(website.body.variations[1]).toMatchObject({ defaultPriceMyr: '30.00', overridePriceMyr: '28.00', priceMyr: '28.00' });
  });

  it('answers 404 for an unknown listing and 400 for a bad id', async () => {
    await get('listings/999999/variations').expect(404);
    await get('listings/abc/variations').expect(400);
  });
});

describe('GET /admin/orders', () => {
  const numbers = (body: { orders: { orderNo: string }[] }) => body.orders.map((order) => order.orderNo);

  it('lists orders newest first with their eSIM states', async () => {
    const { body } = await get('orders').expect(200);

    expect(body).toMatchObject({ total: 3, page: 1, limit: 50 });
    expect(numbers(body)).toEqual(['W-2', 'S-1', 'W-1']);
    expect(body.orders[2]).toEqual({
      id: websiteOrderId,
      channel: 'WEBSITE',
      orderNo: 'W-1',
      channelStatus: null,
      buyerName: 'Aina',
      placedAt: '2026-12-01T23:30:00.000Z',
      esimStatuses: ['FAILED'],
    });
  });

  it('filters by channel and Malaysian day, and pages', async () => {
    expect(numbers((await get('orders?channel=WEBSITE').expect(200)).body)).toEqual(['W-2', 'W-1']);
    expect(numbers((await get('orders?from=2026-12-02&to=2026-12-03').expect(200)).body)).toEqual(['S-1', 'W-1']);
    const second = await get('orders?page=2&limit=2').expect(200);
    expect(second.body).toMatchObject({ total: 3, page: 2, limit: 2 });
    expect(numbers(second.body)).toEqual(['W-1']);
    await get('orders?limit=101').expect(400);
  });

  it('leaves /admin/orders/profit to the profit route', async () => {
    const { body } = await get('orders/profit').expect(200);

    expect(body.orders[0]).toHaveProperty('profitMyr');
  });
});

describe('GET /admin/orders/:id', () => {
  it('shows the items and each eSIM with its latest purchase, without the activation code', async () => {
    const { body } = await get(`orders/${websiteOrderId}`).expect(200);

    expect(body).toMatchObject({ id: websiteOrderId, orderNo: 'W-1', buyerEmail: 'aina@example.com', fxRateUsdMyr: '4' });
    expect(body.items).toEqual([
      {
        id: expect.any(Number),
        productCode: 'P-1',
        tierValues: ['1GB/Day'],
        quantity: 1,
        unitPriceMyr: '12.00',
        esims: [
          {
            id: expect.any(Number),
            status: 'FAILED',
            iccid: null,
            costUsd: '2.00',
            deliveredAt: null,
            providerOrderStatus: null,
            profileStatus: null,
            flaggedReason: null,
            purchaseStatus: 'FAILED',
            purchaseError: '5044: no card available',
          },
        ],
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('LPA:1');
  });

  it('answers 404 for an unknown order', async () => {
    await get('orders/999999').expect(404);
  });
});
