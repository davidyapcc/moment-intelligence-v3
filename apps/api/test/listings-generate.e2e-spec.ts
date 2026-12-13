import { PrismaPg } from '@prisma/adapter-pg';
import { importCatalogueFile } from '../src/catalogue/import-catalogue.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { findUnlistedProducts, generateListings } from '../src/listings/listing-store.js';
import { useTestDatabase } from './test-env.js';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: useTestDatabase() }) });

afterAll(async () => {
  await prisma.$disconnect();
});

describe('generateListings', () => {
  it('skips while there is no catalogue', async () => {
    expect(await generateListings(prisma, 'SHOPEE')).toEqual({
      channel: 'SHOPEE',
      skipped: 'no active provider products; import the catalogue first',
    });
  });

  it('saves each channel once, with every active product in exactly one variation and no platform ids', async () => {
    await importCatalogueFile(prisma);
    expect(await generateListings(prisma, 'SHOPEE')).toEqual({ channel: 'SHOPEE', listings: 36, variations: 570 });
    expect(await generateListings(prisma, 'LAZADA')).toEqual({ channel: 'LAZADA', listings: 16, variations: 570 });
    expect(await generateListings(prisma, 'WEBSITE')).toEqual({ channel: 'WEBSITE', listings: 15, variations: 570 });

    const perChannel = await prisma.variation.groupBy({ by: ['channel'], _count: { providerProductId: true } });
    expect(perChannel.map((c) => [c.channel, c._count.providerProductId]).toSorted()).toEqual([
      ['LAZADA', 570],
      ['SHOPEE', 570],
      ['WEBSITE', 570],
    ]);
    expect(await prisma.listing.count({ where: { externalItemId: { not: null } } })).toBe(0);
    expect(await prisma.variation.count({ where: { externalSkuId: { not: null } } })).toBe(0);

    const listing = await prisma.listing.findFirstOrThrow({
      where: { channel: 'SHOPEE', title: 'China eSIM Day Pass Unlimited, 1-7 Days' },
      include: { variations: { orderBy: { id: 'asc' } } },
    });
    expect(listing.tierNames).toEqual(['Data', 'Days']);
    expect(listing.variations.map((v) => v.tierValues)).toEqual([1, 2, 3, 4, 5, 6, 7].map((d) => ['Unlimited', d === 1 ? '1 Day' : `${d} Days`]));
  });

  it('leaves a channel that already has listings untouched', async () => {
    const before = await prisma.variation.count();
    expect(await generateListings(prisma, 'SHOPEE')).toEqual({ channel: 'SHOPEE', skipped: '36 listings already exist' });
    expect(await prisma.variation.count()).toBe(before);
  });

  it('finds a product added after setup as unlisted on every channel', async () => {
    expect(await findUnlistedProducts(prisma, 'SHOPEE')).toEqual([]);
    const template = await prisma.providerProduct.findFirstOrThrow({ where: { countryGroup: 'SG', type: 'DATA_PLAN' } });
    const { id: _id, createdAt: _c, updatedAt: _u, ...fields } = template;
    await prisma.providerProduct.create({ data: { ...fields, productCode: 'NEW-SG-60D', days: 60 } });

    for (const channel of ['SHOPEE', 'LAZADA', 'WEBSITE'] as const) {
      expect((await findUnlistedProducts(prisma, channel)).map((p) => p.productCode)).toEqual(['NEW-SG-60D']);
    }
  });
});
