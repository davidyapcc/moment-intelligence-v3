import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { useTestDatabase } from './test-env.js';

// The rules idempotency rests on are database constraints (ADR 0005), so these tests hit Postgres.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: useTestDatabase() }) });
const UNIQUE_VIOLATION = { code: 'P2002' };

afterAll(async () => {
  await prisma.$disconnect();
});

let seq = 0;
const next = (prefix: string): string => `${prefix}-${++seq}`;

interface DataAllowance {
  type?: 'DAY_PASS' | 'DATA_PLAN';
  dataPerDayMb?: number;
  dataTotalMb?: number;
  isUnlimited?: boolean;
}

function createProduct(allowance: DataAllowance = { dataPerDayMb: 1024 }) {
  return prisma.providerProduct.create({
    data: {
      productCode: next('P'),
      name: 'Thailand 1GB/Day 7 Days',
      type: 'DAY_PASS',
      countryGroup: 'TH',
      days: 7,
      netPriceUsd: '3.20',
      lastSyncedAt: new Date(),
      ...allowance,
    },
  });
}

async function createVariation(channel: 'SHOPEE' | 'LAZADA' | 'WEBSITE' = 'SHOPEE') {
  const product = await createProduct();
  const listing = await prisma.listing.create({ data: { channel, title: 'Thailand eSIM', tierNames: ['Data', 'Days'] } });
  return prisma.variation.create({
    data: { listingId: listing.id, channel, providerProductId: product.id, tierValues: ['1GB/Day', next('Days')] },
  });
}

async function createOrder(channel: 'SHOPEE' | 'LAZADA' | 'WEBSITE' = 'SHOPEE', externalOrderId = next('O')) {
  return prisma.order.create({ data: { channel, externalOrderId, fxRateUsdMyr: '4.000000', placedAt: new Date() } });
}

async function createEsim() {
  const variation = await createVariation();
  const order = await createOrder();
  const item = await prisma.orderItem.create({
    data: { orderId: order.id, variationId: variation.id, quantity: 1, unitPriceMyr: '19.20' },
  });
  const esim = await prisma.esim.create({ data: { orderItemId: item.id, costUsd: '3.20' } });
  return { order, esim };
}

function purchase(esimId: number, idempotencyKey = randomUUID()) {
  return prisma.providerPurchase.create({ data: { esimId, idempotencyKey, channelOrderNo: next('C') } });
}

function refund(order: { id: number; channel: 'SHOPEE' | 'LAZADA' | 'WEBSITE' }, esimId: number) {
  return prisma.refund.create({
    data: {
      orderId: order.id,
      channel: order.channel,
      externalRefundId: next('R'),
      buyerRefundMyr: '19.20',
      items: { create: { esimId } },
    },
  });
}

describe('database constraints', () => {
  it('rejects the same external order id twice on one channel, but not across channels', async () => {
    await createOrder('SHOPEE', 'SAME');

    await expect(createOrder('SHOPEE', 'SAME')).rejects.toMatchObject(UNIQUE_VIOLATION);
    await expect(createOrder('LAZADA', 'SAME')).resolves.toBeDefined();
  });

  it('rejects a second provider purchase with the same idempotency key', async () => {
    const { esim } = await createEsim();
    const key = randomUUID();
    await prisma.providerPurchase.create({ data: { esimId: esim.id, idempotencyKey: key, channelOrderNo: next('C'), status: 'FAILED' } });

    await expect(purchase(esim.id, key)).rejects.toMatchObject(UNIQUE_VIOLATION);
  });

  it('rejects the same inbound event key from one source, but not from another', async () => {
    await prisma.inboundEvent.create({ data: { source: 'PROVIDER', dedupeKey: '1:abc', payload: {} } });

    await expect(
      prisma.inboundEvent.create({ data: { source: 'PROVIDER', dedupeKey: '1:abc', payload: {} } }),
    ).rejects.toMatchObject(UNIQUE_VIOLATION);
    await expect(prisma.inboundEvent.create({ data: { source: 'SHOPEE', dedupeKey: '1:abc', payload: {} } })).resolves.toBeDefined();
  });

  it('allows one live provider purchase per eSIM, and a new one once it failed', async () => {
    const { esim } = await createEsim();
    const first = await purchase(esim.id);

    await expect(purchase(esim.id)).rejects.toMatchObject(UNIQUE_VIOLATION);

    await prisma.providerPurchase.update({ where: { id: first.id }, data: { status: 'FAILED' } });
    await expect(purchase(esim.id)).resolves.toBeDefined();
    await expect(purchase(esim.id)).rejects.toMatchObject(UNIQUE_VIOLATION);
  });

  it('refunds an eSIM at most once, unless the earlier refund was rejected', async () => {
    const { order, esim } = await createEsim();
    const first = await refund(order, esim.id);

    await expect(refund(order, esim.id)).rejects.toMatchObject(UNIQUE_VIOLATION);

    await prisma.refund.update({ where: { id: first.id }, data: { status: 'REJECTED' } });
    const items = await prisma.refundItem.findMany({ where: { refundId: first.id } });
    expect(items.map((item) => item.status)).toEqual(['REJECTED']); // cascaded from the refund

    await expect(refund(order, esim.id)).resolves.toBeDefined();
  });

  it('sells a provider product at most once per channel', async () => {
    const variation = await createVariation('SHOPEE');
    const listing = await prisma.listing.create({ data: { channel: 'SHOPEE', title: 'Other', tierNames: ['Data'] } });
    const sameProduct = { listingId: listing.id, providerProductId: variation.providerProductId, tierValues: ['1GB/Day'] };

    await expect(prisma.variation.create({ data: { ...sameProduct, channel: 'SHOPEE' } })).rejects.toMatchObject(
      UNIQUE_VIOLATION,
    );
  });

  it("rejects a variation whose channel differs from its listing's", async () => {
    const shopee = await createVariation('SHOPEE');
    // (LAZADA, this product) is free, so only the composite foreign key can refuse it.
    const intoShopeeListing = { listingId: shopee.listingId, providerProductId: shopee.providerProductId, tierValues: ['2GB/Day'] };

    await expect(prisma.variation.create({ data: { ...intoShopeeListing, channel: 'LAZADA' } })).rejects.toThrow(
      /Variation_listingId_channel_fkey/,
    );
  });

  it('allows a platform item id once per channel, and many unpublished listings', async () => {
    const listing = (channel: 'SHOPEE' | 'LAZADA', externalItemId: string | null) =>
      prisma.listing.create({ data: { channel, title: 'Thailand eSIM', tierNames: ['Data'], externalItemId } });
    await listing('SHOPEE', '100');

    await expect(listing('SHOPEE', '100')).rejects.toMatchObject(UNIQUE_VIOLATION);
    await expect(listing('LAZADA', '100')).resolves.toBeDefined();
    await expect(Promise.all([listing('SHOPEE', null), listing('SHOPEE', null)])).resolves.toHaveLength(2);
  });

  it('allows a platform SKU id once per channel, and many unpublished variations', async () => {
    const shopee = await createVariation('SHOPEE');
    const lazada = await createVariation('LAZADA');
    const otherShopee = await createVariation('SHOPEE');
    await prisma.variation.update({ where: { id: shopee.id }, data: { externalSkuId: '200' } });

    await expect(prisma.variation.update({ where: { id: otherShopee.id }, data: { externalSkuId: '200' } })).rejects.toMatchObject(
      UNIQUE_VIOLATION,
    );
    await expect(prisma.variation.update({ where: { id: lazada.id }, data: { externalSkuId: '200' } })).resolves.toBeDefined();
    expect(otherShopee.externalSkuId).toBeNull();
  });

  it('rejects a settlement entry whose sign does not match its kind', async () => {
    const order = await createOrder();
    const entry = { orderId: order.id, currency: 'USD', source: 'PROVIDER_NET_PRICE' } as const;

    await expect(prisma.settlementEntry.create({ data: { ...entry, kind: 'ESIM_COST', amount: '-3.20' } })).resolves.toBeDefined();
    await expect(prisma.settlementEntry.create({ data: { ...entry, kind: 'ESIM_COST', amount: '3.20' } })).rejects.toThrow(
      /SettlementEntry_amount_sign_check/,
    );
  });

  it('rejects a settlement entry in the wrong currency for its kind', async () => {
    const order = await createOrder();
    const entry = { orderId: order.id, source: 'ADMIN' } as const;

    await expect(
      prisma.settlementEntry.create({ data: { ...entry, kind: 'ESIM_COST', amount: '-3.20', currency: 'MYR' } }),
    ).rejects.toThrow(/SettlementEntry_currency_check/);
    await expect(
      prisma.settlementEntry.create({ data: { ...entry, kind: 'CHANNEL_INCOME', amount: '19.20', currency: 'USD' } }),
    ).rejects.toThrow(/SettlementEntry_currency_check/);
  });

  it('records the cost and the provider credit of an eSIM at most once each', async () => {
    const { order, esim } = await createEsim();
    const cost = {
      orderId: order.id,
      esimId: esim.id,
      kind: 'ESIM_COST',
      amount: '-3.20',
      currency: 'USD',
      source: 'PROVIDER_NET_PRICE',
    } as const;
    await prisma.settlementEntry.create({ data: cost });

    await expect(prisma.settlementEntry.create({ data: cost })).rejects.toMatchObject(UNIQUE_VIOLATION);
    const credit = { ...cost, kind: 'PROVIDER_CREDIT', amount: '1.00', source: 'ADMIN' } as const;
    await expect(prisma.settlementEntry.create({ data: credit })).resolves.toBeDefined();
    await expect(prisma.settlementEntry.create({ data: credit })).rejects.toMatchObject(UNIQUE_VIOLATION);
  });

  it.each([
    [{ type: 'DATA_PLAN', dataTotalMb: 5120 }],
    [{ type: 'DAY_PASS', isUnlimited: true }],
  ] as const)('accepts a product with exactly one data allowance: %o', async (allowance) => {
    await expect(createProduct(allowance)).resolves.toBeDefined();
  });

  it.each([
    [{ type: 'DAY_PASS', dataPerDayMb: 1024, isUnlimited: true }, /ProviderProduct_data_check/],
    [{ type: 'DAY_PASS' }, /ProviderProduct_data_check/],
    [{ type: 'DATA_PLAN', dataPerDayMb: 1024 }, /ProviderProduct_data_check/],
    [{ type: 'DAY_PASS', dataPerDayMb: 0 }, /ProviderProduct_dataPerDayMb_check/],
    [{ type: 'DATA_PLAN', dataTotalMb: 0 }, /ProviderProduct_dataTotalMb_check/],
  ] as const)('rejects a product whose data allowance is %o', async (allowance, constraint) => {
    await expect(createProduct(allowance)).rejects.toThrow(constraint);
  });

  it('starts each test file with the pricing row the migration inserts', async () => {
    const config = await prisma.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });

    expect([config.markup.toString(), config.fxRateUsdMyr.toString()]).toEqual(['1.5', '4']);
  });
});
