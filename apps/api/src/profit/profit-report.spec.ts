import { Prisma } from '../generated/prisma/client.js';
import type { ProfitOrder } from './order-profit.js';
import { buildProfitReport, splitByShare } from './profit-report.js';

const money = (value: string) => new Prisma.Decimal(value);
const split = (amount: string, ...weights: string[]) => splitByShare(money(amount), weights.map(money)).map((share) => share.toFixed(2));

interface EsimSpec {
  id: number;
  status?: 'DELIVERED' | 'REFUNDED' | 'FAILED';
  /** Has an ICCID, on itself or on a purchase. */
  isBought?: boolean;
  isBoughtOnPurchaseOnly?: boolean;
}

const item = (destination: string, unitPriceMyr: string, esims: EsimSpec[]) => ({
  unitPriceMyr: money(unitPriceMyr),
  quantity: esims.length,
  variation: { providerProduct: { countryGroup: destination } },
  esims: esims.map(({ id, status = 'DELIVERED', isBought = true, isBoughtOnPurchaseOnly = false }) => ({
    id,
    status,
    iccid: isBought && !isBoughtOnPurchaseOnly ? `iccid-${id}` : null,
    providerPurchases: isBoughtOnPurchaseOnly ? [{ status: 'ISSUED', iccid: `iccid-${id}` }] : [],
  })),
});

const entry = (kind: string, amount: string, extra: { currency?: string; esimId?: number; isFinal?: boolean } = {}) => ({
  id: 1,
  kind,
  amount: money(amount),
  currency: extra.currency ?? 'MYR',
  esimId: extra.esimId ?? null,
  isFinal: extra.isFinal ?? true,
});

/** An approved refund of these eSIMs, its credit already recorded. */
const refund = (buyerRefundMyr: string, ...esimIds: number[]) => ({
  id: 1,
  buyerRefundMyr: money(buyerRefundMyr),
  items: esimIds.map((esimId) => ({ esimId, status: 'APPROVED', providerCreditUsd: money('0'), esim: { iccid: null, providerPurchases: [] } })),
});

let nextOrderId = 0;

function order(
  items: ReturnType<typeof item>[],
  settlementEntries: ReturnType<typeof entry>[],
  { channel = 'WEBSITE', placedAt = '2026-03-10T04:00:00Z', fxRateUsdMyr = '4', refunds = [] as ReturnType<typeof refund>[] } = {},
): ProfitOrder {
  nextOrderId += 1;
  return {
    id: nextOrderId,
    channel,
    externalOrderId: `O-${nextOrderId}`,
    placedAt: new Date(placedAt),
    fxRateUsdMyr: money(fxRateUsdMyr),
    items,
    settlementEntries,
    refunds,
  } as unknown as ProfitOrder;
}

describe('splitByShare', () => {
  it('splits in proportion to the weights', () => {
    expect(split('30.00', '10', '20')).toEqual(['10.00', '20.00']);
  });

  it('gives the rounding remainder to the largest weight', () => {
    expect(split('10.00', '1', '2')).toEqual(['3.33', '6.67']);
    expect(split('0.05', '1', '1', '1')).toEqual(['0.01', '0.02', '0.02']);
    expect(split('1.00', '1', '1', '1')).toEqual(['0.34', '0.33', '0.33']);
  });

  it('keeps the sum for money going out', () => {
    expect(split('-10.00', '2', '1')).toEqual(['-6.67', '-3.33']);
    expect(split('-1.00', '1', '1', '1')).toEqual(['-0.34', '-0.33', '-0.33']);
  });

  it('gives everything to the first when nothing was charged', () => {
    expect(split('-0.50', '0', '0')).toEqual(['-0.50', '0.00']);
  });
});

describe('buildProfitReport', () => {
  it('splits order money by sale value and sends each eSIM entry to its own destination', () => {
    const rows = buildProfitReport([
      order(
        [item('TH', '10.00', [{ id: 1 }]), item('SG', '10.00', [{ id: 2 }, { id: 3 }])],
        [
          entry('CHANNEL_INCOME', '30.00'),
          entry('FEE', '-1.00'),
          entry('ESIM_COST', '-1.00', { currency: 'USD', esimId: 1 }),
          entry('ESIM_COST', '-2.00', { currency: 'USD', esimId: 2 }),
          entry('PROVIDER_CREDIT', '0.50', { currency: 'USD', esimId: 3 }),
        ],
      ),
    ]);

    expect(rows.map(({ destination, totals, profitMyr }) => ({ destination, totals, profitMyr }))).toEqual([
      {
        destination: 'SG',
        totals: { CHANNEL_INCOME: '20.00', ESIM_COST: '-8.00', BUYER_REFUND: '0.00', PROVIDER_CREDIT: '2.00', FEE: '-0.67' },
        profitMyr: '13.33',
      },
      {
        destination: 'TH',
        totals: { CHANNEL_INCOME: '10.00', ESIM_COST: '-4.00', BUYER_REFUND: '0.00', PROVIDER_CREDIT: '0.00', FEE: '-0.33' },
        profitMyr: '5.67',
      },
    ]);
  });

  const refundsOf = (rows: ReturnType<typeof buildProfitReport>) =>
    rows.map(({ destination, totals }) => `${destination} ${totals.BUYER_REFUND}`);

  it('takes a website refund off the destination of the eSIM it names only', () => {
    const items = [item('TH', '10.00', [{ id: 1, status: 'REFUNDED' }]), item('SG', '10.00', [{ id: 2 }])];
    const entries = [entry('CHANNEL_INCOME', '20.00'), entry('BUYER_REFUND', '-10.00')];

    const rows = buildProfitReport([order(items, entries, { refunds: [refund('10.00', 1)] })]);

    expect(refundsOf(rows)).toEqual(['SG 0.00', 'TH -10.00']);
  });

  it('splits each website refund across the eSIMs it names, by sale value', () => {
    const items = [item('TH', '10.00', [{ id: 1 }, { id: 2 }]), item('SG', '20.00', [{ id: 3 }]), item('VN', '10.00', [{ id: 4 }])];
    const entries = [entry('BUYER_REFUND', '-15.00'), entry('BUYER_REFUND', '-4.00')];

    const rows = buildProfitReport([order(items, entries, { refunds: [refund('15.00', 1, 3), refund('4.00', 2)] })]);

    expect(refundsOf(rows)).toEqual(['SG -10.00', 'TH -9.00', 'VN 0.00']);
  });

  it('splits a marketplace refund across the whole order, whatever it names', () => {
    const items = [item('TH', '10.00', [{ id: 1, status: 'REFUNDED' }]), item('SG', '10.00', [{ id: 2 }])];
    const entries = [entry('BUYER_REFUND', '-10.00')];

    const rows = buildProfitReport([order(items, entries, { channel: 'LAZADA', refunds: [refund('10.00', 1)] })]);

    expect(refundsOf(rows)).toEqual(['SG -5.00', 'TH -5.00']);
  });

  it('adds up USD entries already converted and rounded one by one', () => {
    const esims = [{ id: 1 }, { id: 2 }];
    const costs = esims.map(({ id }) => entry('ESIM_COST', '-2.00', { currency: 'USD', esimId: id }));

    const [row] = buildProfitReport([order([item('TH', '12.00', esims)], costs, { fxRateUsdMyr: '4.123456' })]);

    // 2 x 8.246912 rounds to 2 x 8.25; summed first it would be 16.49.
    expect(row!.totals.ESIM_COST).toBe('-16.50');
  });

  it('buckets by the Malaysian day the order was placed', () => {
    const on = (placedAt: string) =>
      order([item('TH', '10.00', [{ id: 1 }])], [entry('CHANNEL_INCOME', '10.00')], { placedAt });

    const rows = buildProfitReport([on('2026-03-10T15:59:59.999Z'), on('2026-03-10T16:00:00Z'), on('2026-03-09T16:00:00Z')]);

    expect(rows.map(({ day, orders }) => ({ day, orders }))).toEqual([
      { day: '2026-03-10', orders: 2 },
      { day: '2026-03-11', orders: 1 },
    ]);
  });

  it('counts the refund rate over bought eSIMs only', () => {
    const [row] = buildProfitReport([
      order(
        [
          item('TH', '10.00', [
            { id: 1 },
            { id: 2, status: 'REFUNDED' },
            { id: 3, status: 'REFUNDED', isBought: false },
            { id: 4, status: 'FAILED', isBought: false },
            { id: 5, isBoughtOnPurchaseOnly: true },
          ]),
        ],
        [entry('CHANNEL_INCOME', '50.00')],
      ),
    ]);

    expect(row).toMatchObject({ esimsBought: 3, esimsRefunded: 1, refundRate: 0.3333 });
  });

  it('has no refund rate while nothing was bought', () => {
    const [row] = buildProfitReport([order([item('TH', '10.00', [{ id: 1, isBought: false }])], [entry('CHANNEL_INCOME', '10.00')])]);

    expect(row).toMatchObject({ esimsBought: 0, esimsRefunded: 0, refundRate: null });
  });

  it('counts the orders of each row whose figures are not final', () => {
    const of = (isFinal: boolean, channel: string) =>
      order([item('TH', '10.00', [{ id: 1 }])], [entry('CHANNEL_INCOME', '10.00', { isFinal })], { channel });

    const rows = buildProfitReport([of(true, 'SHOPEE'), of(false, 'SHOPEE'), of(true, 'LAZADA')]);

    expect(rows.map(({ channel, orders, notFinalOrders }) => ({ channel, orders, notFinalOrders }))).toEqual([
      { channel: 'LAZADA', orders: 1, notFinalOrders: 0 },
      { channel: 'SHOPEE', orders: 2, notFinalOrders: 1 },
    ]);
  });

  it('leaves out an order that was never paid: no money and no eSIM', () => {
    expect(buildProfitReport([order([item('TH', '10.00', [])], [])])).toEqual([]);
  });
});
