import { setTimeout as sleep } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import { writeCatalogue } from '../src/catalogue/import-catalogue.js';
import type { NormalisedProduct } from '../src/catalogue/normalise-catalogue.js';
import type { Channel } from '../src/generated/prisma/enums.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { LISTING_PRICES_CHANGED } from '../src/pricing/price-changes.js';
import { PricingService } from '../src/pricing/pricing.service.js';
import { OutboxRelay } from '../src/queue/outbox-relay.js';

// At the seeded 1.5 × 4: USD 1.00 sells at MYR 6.00 and USD 2.00 at MYR 12.00.
const product = (productCode: string, netPriceUsd: string, days: number): NormalisedProduct => ({
  productCode,
  name: productCode,
  type: 'DATA_PLAN',
  countryGroup: 'SG',
  dataPerDayMb: null,
  dataTotalMb: 1024,
  isUnlimited: false,
  days,
  netPriceUsd,
});
const CATALOGUE = [product('CHEAP', '1.00', 1), product('DEAR', '2.00', 7)];

let app: INestApplication<App>;
let prisma: PrismaService;
let pricing: PricingService;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  prisma = app.get(PrismaService);
  pricing = app.get(PricingService);
  // These tests look at the messages pricing writes, so none may be relayed meanwhile.
  app.get(OutboxRelay).onApplicationShutdown();
});

afterAll(async () => {
  await app.close();
});

// Every test starts with the two products listed once on each channel, and nothing queued.
let listings: Record<Channel, { id: number; cheap: number; dear: number }>;

beforeEach(async () => {
  await prisma.outboxMessage.deleteMany();
  await prisma.variation.deleteMany();
  await prisma.listing.deleteMany();
  await prisma.providerProduct.deleteMany();
  await prisma.pricingConfig.update({ where: { id: 1 }, data: { markup: '1.5', fxRateUsdMyr: '4' } });
  await writeCatalogue(prisma, { products: CATALOGUE, rejected: [] });
  const products = await prisma.providerProduct.findMany({ orderBy: { days: 'asc' } });

  const list = async (channel: Channel) => {
    const listing = await prisma.listing.create({
      data: {
        channel,
        title: `Singapore on ${channel}`,
        tierNames: ['Data', 'Days'],
        variations: { create: products.map((p) => ({ providerProductId: p.id, tierValues: ['1GB', `${p.days} Days`] })) },
      },
      include: { variations: { orderBy: { id: 'asc' } } },
    });
    return { id: listing.id, cheap: listing.variations[0]!.id, dear: listing.variations[1]!.id };
  };
  listings = { SHOPEE: await list('SHOPEE'), LAZADA: await list('LAZADA'), WEBSITE: await list('WEBSITE') };
});

const admin = (method: 'put' | 'delete', path: string) =>
  request(app.getHttpServer())[method](path).set(ADMIN_API_KEY_HEADER, process.env.ADMIN_API_KEY!);
const override = (variationId: number, priceMyr: string) => admin('put', `/admin/variations/${variationId}/override`).send({ priceMyr });
const clearOverride = (variationId: number) => admin('delete', `/admin/variations/${variationId}/override`);
const setConfig = (markup: string, fxRateUsdMyr: string) => admin('put', '/admin/pricing-config').send({ markup, fxRateUsdMyr });

const queued = async (): Promise<number[]> => {
  const messages = await prisma.outboxMessage.findMany({ where: { type: LISTING_PRICES_CHANGED }, orderBy: { id: 'asc' } });
  return messages.map((m) => (m.payload as { listingId: number }).listingId).toSorted((a, b) => a - b);
};
const marketplaceIds = () => [listings.SHOPEE.id, listings.LAZADA.id].toSorted((a, b) => a - b);
const flaggedReason = async (listingId: number) => (await prisma.listing.findUniqueOrThrow({ where: { id: listingId } })).flaggedReason;
const syncStatus = async (variationId: number) => (await prisma.variation.findUniqueOrThrow({ where: { id: variationId } })).priceSyncStatus;
const markSynced = () => prisma.variation.updateMany({ data: { priceSyncStatus: 'SYNCED' } });

describe('override endpoints', () => {
  it('set and clear a price on one channel only, queueing that listing', async () => {
    const { SHOPEE, LAZADA, WEBSITE } = listings;
    await markSynced();

    await override(SHOPEE.cheap, '7.5').expect(200, { variationId: SHOPEE.cheap, priceMyr: '7.50', source: 'OVERRIDE' });

    expect(await pricing.priceFor(SHOPEE.cheap)).toEqual({ priceMyr: '7.50', source: 'OVERRIDE' });
    expect(await pricing.priceFor(LAZADA.cheap)).toEqual({ priceMyr: '6.00', source: 'DEFAULT' });
    expect(await pricing.priceFor(WEBSITE.cheap)).toEqual({ priceMyr: '6.00', source: 'DEFAULT' });
    expect(await pricing.pricesForListing(SHOPEE.id)).toEqual([
      { variationId: SHOPEE.cheap, priceMyr: '7.50', source: 'OVERRIDE' },
      { variationId: SHOPEE.dear, priceMyr: '12.00', source: 'DEFAULT' },
    ]);
    expect(await queued()).toEqual([SHOPEE.id]);
    expect([await syncStatus(SHOPEE.cheap), await syncStatus(SHOPEE.dear)]).toEqual(['PENDING', 'SYNCED']);

    await clearOverride(SHOPEE.cheap).expect(200, { variationId: SHOPEE.cheap, priceMyr: '6.00', source: 'DEFAULT' });
  });

  it('queues nothing for the website', async () => {
    await override(listings.WEBSITE.cheap, '1.00').expect(200);

    expect(await queued()).toEqual([]);
  });

  it('writes no second message while one is pending, and a new one once it was sent', async () => {
    const { SHOPEE } = listings;
    await override(SHOPEE.cheap, '7.00').expect(200);
    await override(SHOPEE.cheap, '8.00').expect(200);
    expect(await queued()).toEqual([SHOPEE.id]);

    await prisma.outboxMessage.updateMany({ data: { status: 'SENT' } });
    await override(SHOPEE.cheap, '9.00').expect(200);

    expect(await queued()).toEqual([SHOPEE.id, SHOPEE.id]);
  });

  it('writes a new message when the relay takes the pending one during a change', async () => {
    const { SHOPEE } = listings;
    await override(SHOPEE.cheap, '7.00').expect(200);
    let change: Promise<unknown> | undefined;

    // Stands in for the relay: it holds the pending row while the next change arrives, then marks it sent.
    await prisma.$transaction(async (tx) => {
      await tx.outboxMessage.updateMany({ data: { status: 'SENT' } });
      change = override(SHOPEE.cheap, '8.00')
        .expect(200)
        .then();
      await sleep(300);
    });
    await change;

    expect(await queued()).toEqual([SHOPEE.id, SHOPEE.id]);
  });

  it('keeps refusing wider gaps while a price on the listing is zero', async () => {
    const { SHOPEE } = listings;
    await prisma.providerProduct.update({ where: { productCode: 'CHEAP' }, data: { netPriceUsd: '0' } });

    await override(SHOPEE.dear, '9999999.00').expect(422);
    await override(SHOPEE.cheap, '2.00').expect(200); // the repair
  });

  it('repairs a listing with two zero prices one at a time', async () => {
    const { SHOPEE } = listings;
    await writeCatalogue(prisma, { products: [product('CHEAP', '0', 1), product('FREE', '0', 3)], rejected: [] });
    const free = await prisma.providerProduct.findUniqueOrThrow({ where: { productCode: 'FREE' } });
    const third = await prisma.variation.create({
      data: { listingId: SHOPEE.id, channel: 'SHOPEE', providerProductId: free.id, tierValues: ['1GB', '3 Days'] },
    });

    await override(SHOPEE.dear, '9999999.00').expect(422);
    await override(SHOPEE.cheap, '2.00').expect(200);
    await override(third.id, '2.00').expect(200);
  });

  it('repairs a listing whose prices are all zero', async () => {
    const { SHOPEE } = listings;
    await writeCatalogue(prisma, { products: [product('CHEAP', '0', 1), product('DEAR', '0', 7)], rejected: [] });

    await override(SHOPEE.cheap, '2.00').expect(200);
    await override(SHOPEE.dear, '2.00').expect(200);
  });

  it('queues nothing for a change that leaves the price as it was', async () => {
    const { SHOPEE } = listings;
    await markSynced();

    await override(SHOPEE.cheap, '6.00').expect(200);
    await clearOverride(SHOPEE.cheap).expect(200);
    await clearOverride(SHOPEE.dear).expect(200);

    expect(await queued()).toEqual([]);
    expect([await syncStatus(SHOPEE.cheap), await syncStatus(SHOPEE.dear)]).toEqual(['SYNCED', 'SYNCED']);
  });

  it('rejects a Shopee price past 7×, naming the listing and the allowed range, and changes nothing', async () => {
    const { SHOPEE, LAZADA } = listings;

    const { body } = await override(SHOPEE.cheap, '1.71').expect(422);

    expect(body.message).toContain('"Singapore on SHOPEE"');
    expect(body.message).toContain('MYR 1.72 to 84.00');
    expect(await pricing.priceFor(SHOPEE.cheap)).toEqual({ priceMyr: '6.00', source: 'DEFAULT' });
    expect(await queued()).toEqual([]);
    await override(SHOPEE.cheap, '1.72').expect(200);
    await override(SHOPEE.dear, '12.04').expect(200); // exactly 7× 1.72
    await override(SHOPEE.dear, '12.05').expect(422);
    await override(LAZADA.cheap, '1.00').expect(200);
  });

  it('rejects clearing an override when the default price would break 7×', async () => {
    const { SHOPEE } = listings;
    await override(SHOPEE.cheap, '40.00').expect(200);
    await override(SHOPEE.dear, '100.00').expect(200);

    await clearOverride(SHOPEE.cheap).expect(422);

    expect(await pricing.priceFor(SHOPEE.cheap)).toEqual({ priceMyr: '40.00', source: 'OVERRIDE' });
  });

  it('lets an admin repair a listing that is already past 7× one price at a time', async () => {
    const { SHOPEE } = listings;
    await prisma.variation.updateMany({ where: { id: SHOPEE.cheap }, data: { overridePriceMyr: '1.00' } });

    await override(SHOPEE.cheap, '0.90').expect(422); // wider
    await override(SHOPEE.cheap, '1.50').expect(200); // still 8×, but narrower
  });

  it('keeps concurrent overrides from breaking 7× together', async () => {
    const { SHOPEE } = listings;
    for (let round = 0; round < 5; round++) {
      await prisma.variation.updateMany({ data: { overridePriceMyr: null } });

      // Each passes on its own (12 ÷ 2 and 40 ÷ 6), but together they are 20×.
      const responses = await Promise.all([override(SHOPEE.cheap, '2.00'), override(SHOPEE.dear, '40.00')]);

      expect(responses.map((r) => r.status).toSorted()).toEqual([200, 422]);
    }
  });

  it.each([['0'], ['0.00'], ['-1'], ['1.234'], ['abc'], ['10000000000']])('rejects the price %s', async (priceMyr) => {
    await override(listings.SHOPEE.cheap, priceMyr).expect(400);
  });

  it('answers 404 for an unknown variation and 400 for a bad id', async () => {
    await override(999_999, '7.00').expect(404);
    await clearOverride(999_999).expect(404);
    await admin('put', '/admin/variations/99999999999/override').send({ priceMyr: '7.00' }).expect(400);
  });

  it('needs the admin key', async () => {
    await request(app.getHttpServer()).put(`/admin/variations/${listings.SHOPEE.cheap}/override`).send({ priceMyr: '7.00' }).expect(401);
    await request(app.getHttpServer()).delete(`/admin/variations/${listings.SHOPEE.cheap}/override`).expect(401);
    await request(app.getHttpServer()).put('/admin/pricing-config').send({ markup: '2', fxRateUsdMyr: '4' }).expect(401);
  });
});

describe('PUT /admin/pricing-config', () => {
  it('re-derives default prices, keeps overrides and queues each marketplace listing once', async () => {
    const { SHOPEE, LAZADA, WEBSITE } = listings;
    await override(LAZADA.cheap, '7.00').expect(200);
    await markSynced();

    await setConfig('2', '4.5').expect(200, { markup: '2', fxRateUsdMyr: '4.5', flaggedListings: [] });

    expect(await pricing.priceFor(SHOPEE.cheap)).toEqual({ priceMyr: '9.00', source: 'DEFAULT' });
    expect(await pricing.priceFor(WEBSITE.dear)).toEqual({ priceMyr: '18.00', source: 'DEFAULT' });
    expect(await pricing.priceFor(LAZADA.cheap)).toEqual({ priceMyr: '7.00', source: 'OVERRIDE' });
    expect(await queued()).toEqual(marketplaceIds());
    expect([await syncStatus(SHOPEE.dear), await syncStatus(LAZADA.cheap)]).toEqual(['PENDING', 'SYNCED']);
  });

  it('queues nothing when the same values are saved again', async () => {
    await markSynced();

    const { body } = await setConfig('1.50', '4.0').expect(200);

    expect(body.flaggedListings).toEqual([]);
    expect(await queued()).toEqual([]);
    expect(await syncStatus(listings.SHOPEE.cheap)).toBe('SYNCED');
  });

  it('compares with what a save still in progress writes, not the values before it', async () => {
    let change: Promise<unknown> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.pricingConfig.update({ where: { id: 1 }, data: { markup: '2' } });
      change = setConfig('1.5', '4').expect(200).then();
      await sleep(300);
    });
    await change;

    expect(await queued()).toEqual(marketplaceIds());
  });

  it('flags a mixed listing that now breaks 7×, and still queues it', async () => {
    const { SHOPEE, LAZADA } = listings;
    await override(SHOPEE.cheap, '2.00').expect(200);
    await override(LAZADA.cheap, '2.00').expect(200);
    await prisma.outboxMessage.deleteMany();

    const { body } = await setConfig('3', '4').expect(200);

    expect(body.flaggedListings).toEqual([
      { listingId: SHOPEE.id, title: 'Singapore on SHOPEE', reason: 'highest price 24 is more than 7× the lowest 2' },
    ]);
    expect(await flaggedReason(SHOPEE.id)).toBe('highest price 24 is more than 7× the lowest 2');
    expect(await flaggedReason(LAZADA.id)).toBeNull();
    expect(await queued()).toEqual(marketplaceIds());
  });

  it.each([
    [{ markup: '0', fxRateUsdMyr: '4' }],
    [{ markup: '1.5' }],
    [{ markup: '1.23456', fxRateUsdMyr: '4' }],
    [{ markup: '1.5', fxRateUsdMyr: 4 }],
    [{ markup: '10000', fxRateUsdMyr: '4' }],
  ])('rejects %j', async (body) => {
    await admin('put', '/admin/pricing-config').send(body).expect(400);
  });
});

describe('a provider cost change in writeCatalogue', () => {
  const sync = (cheapCost: string) =>
    writeCatalogue(prisma, { products: [product('CHEAP', cheapCost, 1), product('DEAR', '2.00', 7)], rejected: [] });

  it('queues the marketplace listings and flags the Shopee one it pushes past 7×', async () => {
    const { SHOPEE, LAZADA } = listings;
    await markSynced();

    await sync('0.20'); // 1.20 against 12.00

    expect(await pricing.priceFor(SHOPEE.cheap)).toEqual({ priceMyr: '1.20', source: 'DEFAULT' });
    expect(await queued()).toEqual(marketplaceIds());
    expect(await flaggedReason(SHOPEE.id)).toBe('highest price 12 is more than 7× the lowest 1.2');
    expect(await flaggedReason(LAZADA.id)).toBeNull();
    expect([await syncStatus(SHOPEE.cheap), await syncStatus(SHOPEE.dear)]).toEqual(['PENDING', 'SYNCED']);
  });

  it('leaves a listing alone when its changed product is overridden', async () => {
    await override(listings.SHOPEE.cheap, '6.00').expect(200);
    await override(listings.LAZADA.cheap, '6.00').expect(200);
    await prisma.outboxMessage.deleteMany();

    await sync('0.20');

    expect(await queued()).toEqual([]);
    expect(await flaggedReason(listings.SHOPEE.id)).toBeNull();
  });

  it('queues nothing when no cost changed', async () => {
    await sync('1.00');

    expect(await queued()).toEqual([]);
  });
});
