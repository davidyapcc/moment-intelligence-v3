import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import type { Channel, ProviderProductStatus } from '../src/generated/prisma/enums.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/** The website's shop page: its own listings, public and read-only. */

let app: INestApplication<App>;
let prisma: PrismaService;
let listingId: number;
let defaultPriced: number;
let overridden: number;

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

// netPriceUsd 2.00 sells at 12.00 by default (x 1.5 x 4).
async function seed(): Promise<void> {
  const product = async (productCode: string, netPriceUsd: string, status: ProviderProductStatus = 'ACTIVE') =>
    (
      await prisma.providerProduct.create({
        data: { productCode, name: productCode, type: 'DAY_PASS', countryGroup: 'CN', dataPerDayMb: 1024, days: 7, netPriceUsd, status, lastSyncedAt: new Date() },
      })
    ).id;
  const [small, big, gone] = [await product('P-1', '2.00'), await product('P-2', '5.00'), await product('P-3', '9.00', 'DISCONTINUED')];
  const listing = async (channel: Channel, title: string) =>
    (await prisma.listing.create({ data: { channel, title, tierNames: ['Data'], flaggedReason: 'admin only' } })).id;
  const variation = async (listingId: number, channel: Channel, providerProductId: number, value: string, overridePriceMyr?: string) =>
    (await prisma.variation.create({ data: { listingId, channel, providerProductId, tierValues: [value], overridePriceMyr } })).id;

  listingId = await listing('WEBSITE', 'China');
  defaultPriced = await variation(listingId, 'WEBSITE', small, '1GB/Day');
  overridden = await variation(listingId, 'WEBSITE', big, '2GB/Day', '28.00');
  await variation(listingId, 'WEBSITE', gone, '3GB/Day');
  // A marketplace listing is not the website's to show.
  await variation(await listing('SHOPEE', 'Shopee China'), 'SHOPEE', small, '1GB/Day');
}

describe('GET /listings', () => {
  it('lists website listings on sale, without a key and without cost, override or publish fields', async () => {
    const { body } = await request(app.getHttpServer()).get('/listings').expect(200);

    expect(body).toEqual([
      {
        id: listingId,
        title: 'China',
        tiers: [{ name: 'Data', values: ['1GB/Day', '2GB/Day'] }],
        variations: [
          { id: defaultPriced, tierValues: ['1GB/Day'], priceMyr: '12.00' },
          { id: overridden, tierValues: ['2GB/Day'], priceMyr: '28.00' },
        ],
      },
    ]);
  });

  it('leaves out a listing with nothing left on sale', async () => {
    await prisma.providerProduct.updateMany({ data: { status: 'DISCONTINUED' } });

    const { body } = await request(app.getHttpServer()).get('/listings').expect(200);

    expect(body).toEqual([]);
  });
});
