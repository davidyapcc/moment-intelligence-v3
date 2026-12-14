import { INCOME_ESTIMATE_LABEL } from '../channels/channel-adapters.js';
import { Prisma } from '../generated/prisma/client.js';
import { toOrderProfit, type ProfitOrder } from './order-profit.js';

type Purchase = 'CREATED' | 'ACCEPTED' | 'ISSUED' | 'FAILED';

interface Spec {
  channel?: 'WEBSITE' | 'SHOPEE' | 'LAZADA';
  channelStatus?: string | null;
  esims?: [status: string, purchase?: Purchase][];
  /** Sources of final entries; none means no money recorded. */
  sources?: string[];
  /** Source of an income estimate the platform has not replaced yet. */
  estimate?: string;
}

function profitOf({ channel = 'WEBSITE', channelStatus = null, esims = [['DELIVERED', 'ISSUED']], sources = ['WEBSITE_PAYMENT'], estimate }: Spec) {
  const income = { kind: 'CHANNEL_INCOME', amount: new Prisma.Decimal(10), currency: 'MYR', esimId: null };
  return toOrderProfit({
    id: 1,
    channel,
    channelStatus,
    externalOrderId: 'O-1',
    placedAt: new Date(),
    fxRateUsdMyr: new Prisma.Decimal(4),
    settlementEntries: [
      ...sources.map((source) => ({ ...income, source, label: null, isFinal: true })),
      ...(estimate ? [{ ...income, source: estimate, label: INCOME_ESTIMATE_LABEL, isFinal: false }] : []),
    ],
    refunds: [{ id: 7, buyerRefundMyr: new Prisma.Decimal(10), items: [] }],
    items: [{ esims: esims.map(([status, purchase], id) => ({ id, status, iccid: null, providerPurchases: purchase ? [{ status: purchase }] : [] })) }],
  } as unknown as ProfitOrder);
}

describe('isFinal', () => {
  it.each([['PENDING', undefined], ['PURCHASING', 'CREATED'], ['PURCHASING', 'ACCEPTED'], ['FAILED', 'FAILED']] as const)(
    'is false on a website order with an eSIM %s',
    (status, purchase) => {
      expect(profitOf({ esims: [['DELIVERED', 'ISSUED'], [status, purchase]] }).isFinal).toBe(false);
    },
  );

  it('is true on a website order once every eSIM is bought or given up', () => {
    expect(profitOf({ esims: [['ISSUED', 'ISSUED'], ['DELIVERED', 'ISSUED'], ['REFUNDED', 'FAILED'], ['REFUNDED']] }).isFinal).toBe(true);
  });

  it('is false while a refunded eSIM is still being bought', () => {
    expect(profitOf({ esims: [['REFUNDED', 'ACCEPTED']] }).isFinal).toBe(false);
  });

  it.each([
    ['SHOPEE', 'CANCELLED'],
    ['LAZADA', 'canceled'],
  ] as const)('is true on a cancelled %s order that bought nothing', (channel, channelStatus) => {
    const nothing = { channel, sources: [] };
    expect(profitOf({ ...nothing, channelStatus, esims: [['REFUNDED', 'FAILED']] }).isFinal).toBe(true);
    expect(profitOf({ ...nothing, channelStatus, esims: [] }).isFinal).toBe(true);
    // Still to buy, or not cancelled: money may yet move.
    expect(profitOf({ ...nothing, channelStatus, esims: [['PURCHASING', 'ACCEPTED']] }).isFinal).toBe(false);
    expect(profitOf({ ...nothing, channelStatus: 'UNPAID', esims: [] }).isFinal).toBe(false);
  });
});

describe('refund information lines', () => {
  const note = (spec: Spec) => profitOf(spec).infoLines[0]?.note;

  it.each([
    ['SHOPEE', 'SHOPEE_ESCROW', 'Included in Shopee escrow', 'Awaiting Shopee escrow; not in the estimate', 'No Shopee escrow for this order'],
    ['LAZADA', 'LAZADA_FINANCE', 'In Lazada finance', 'Awaiting Lazada finance; not in the estimate', 'No Lazada finance figures for this order'],
  ] as const)('point at %s figures only when the platform has reported some', (channel, source, included, awaiting, none) => {
    expect(note({ channel, sources: [source] })).toBe(included);
    expect(note({ channel, sources: [source], estimate: source })).toBe(included);
    expect(note({ channel, sources: [], estimate: source })).toBe(awaiting);
    expect(note({ channel, sources: [] })).toBe(none);
  });
});
