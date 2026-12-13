import { readFile } from 'node:fs/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { CATALOGUE_FILE, importCatalogueFile, writeCatalogue, type ImportReport } from '../src/catalogue/import-catalogue.js';
import { normaliseCatalogue, type NormalisedCatalogue } from '../src/catalogue/normalise-catalogue.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { useTestDatabase } from './test-env.js';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: useTestDatabase() }) });

afterAll(async () => {
  await prisma.$disconnect();
});

const allProducts = () => prisma.providerProduct.findMany({ orderBy: { id: 'asc' } });

async function loadCatalogue(): Promise<NormalisedCatalogue> {
  const body = JSON.parse(await readFile(CATALOGUE_FILE, 'utf8')) as { data: unknown };
  return normaliseCatalogue(body.data);
}

describe('provider catalogue import', () => {
  // Every test starts from the seeded catalogue; tests that change it put it back, so any one can run alone.
  let seedReport: ImportReport;
  beforeAll(async () => {
    seedReport = await importCatalogueFile(prisma);
  });

  it('seeds all 570 products, with the expected count per country group and type', async () => {
    expect(seedReport).toEqual({ created: 570, updated: 0, unchanged: 0, discontinued: 0, rejected: [] });
    const counts = await prisma.providerProduct.groupBy({ by: ['countryGroup', 'type'], _count: true });
    const byGroup = Object.fromEntries(counts.map((c) => [`${c.countryGroup} ${c.type}`, c._count]));
    expect(byGroup).toEqual({
      ...Object.fromEntries(['CN', 'TH', 'SG', 'VN'].flatMap((g) => [[`${g} DAY_PASS`, 60], [`${g} DATA_PLAN`, 42]])),
      'HK|MO DAY_PASS': 120,
      'HK|MO DATA_PLAN': 42,
    });
  });

  it('finds the top-tier day passes: Unlimited for four groups, 100GB/Day for HK & MO', async () => {
    const unlimited = await prisma.providerProduct.groupBy({ by: ['countryGroup'], where: { isUnlimited: true }, _count: true });
    const hkMoTop = await prisma.providerProduct.count({ where: { countryGroup: 'HK|MO', dataPerDayMb: 100 * 1024 } });

    expect(Object.fromEntries(unlimited.map((u) => [u.countryGroup, u._count]))).toEqual({ CN: 15, TH: 15, SG: 15, VN: 15 });
    expect(hkMoTop).toBe(30);
  });

  it('changes nothing when the same catalogue is imported again', async () => {
    const before = await allProducts();

    const report = await importCatalogueFile(prisma);

    expect(report).toEqual({ created: 0, updated: 0, unchanged: 570, discontinued: 0, rejected: [] });
    expect(await allProducts()).toEqual(before);
  });

  it('updates a changed cost, discontinues a missing product and revives it when it returns', async () => {
    const catalogue = await loadCatalogue();
    const [first, second, ...rest] = catalogue.products;
    if (!first || !second) throw new Error('catalogue is empty');
    const later = new Date('2027-01-01T00:00:00Z');

    const report = await writeCatalogue(prisma, { products: [{ ...first, netPriceUsd: '99.99' }, ...rest], rejected: [] }, later);

    expect(report).toMatchObject({ created: 0, updated: 1, unchanged: 568, discontinued: 1 });
    const repriced = await prisma.providerProduct.findUniqueOrThrow({ where: { productCode: first.productCode } });
    expect(repriced.netPriceUsd.toFixed(2)).toBe('99.99');
    expect(repriced.lastSyncedAt).toEqual(later);
    const gone = await prisma.providerProduct.findUniqueOrThrow({ where: { productCode: second.productCode } });
    expect(gone.status).toBe('DISCONTINUED');

    const back = await writeCatalogue(prisma, catalogue);

    expect(back).toMatchObject({ created: 0, updated: 2, unchanged: 568, discontinued: 0 });
    expect(await prisma.providerProduct.count({ where: { status: 'ACTIVE' } })).toBe(570);
  });

  it('does not discontinue anything when a row was rejected, since that product is absent too', async () => {
    const { products } = await loadCatalogue();
    const rejected = [{ index: 0, productCode: products[0]?.productCode, reason: 'test' }];

    const report = await writeCatalogue(prisma, { products: products.slice(1), rejected });

    expect(report).toMatchObject({ discontinued: 0, rejected });
    expect(await prisma.providerProduct.count({ where: { status: 'DISCONTINUED' } })).toBe(0);
  });
});
