import { checkListing, LISTING_LIMITS, type ListingLimits } from './listing-limits.js';
import { flagProducts, groupListings, type GroupableProduct, type GroupedListing, type ListingGrouping } from './group-listings.js';

// Small hand-made grids. The full catalogue is covered in group-listings.catalogue.spec.ts.

const PRICING = { markup: 1.5, fxRateUsdMyr: 4 };
const limits = (overrides: Partial<ListingLimits>): ListingLimits => ({ ...LISTING_LIMITS.WEBSITE, ...overrides });

const dataPlan = (gb: number, days: number, priceUsd = 1): GroupableProduct => ({
  productCode: `SG-${gb}GB-${days}D`,
  type: 'DATA_PLAN',
  countryGroup: 'SG',
  dataPerDayMb: null,
  dataTotalMb: gb * 1024,
  isUnlimited: false,
  days,
  netPriceUsd: priceUsd.toFixed(2),
});
const dayPass = (countryGroup: string, perDay: number | 'Unlimited', days: number): GroupableProduct => ({
  productCode: `${countryGroup}-${perDay}-${days}D`,
  type: 'DAY_PASS',
  countryGroup,
  dataPerDayMb: perDay === 'Unlimited' ? null : perDay * 1024,
  dataTotalMb: null,
  isUnlimited: perDay === 'Unlimited',
  days,
  netPriceUsd: '1.00',
});
const plans = (gbs: number[], days: number[]): GroupableProduct[] => gbs.flatMap((gb) => days.map((d) => dataPlan(gb, d)));
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const sizes = ({ listings }: ListingGrouping): number[] => listings.map((l) => l.variations.length);
const tierValues = (listing: GroupedListing, tier: 0 | 1): string[] => [...new Set(listing.variations.map((v) => v.tierValues[tier]!))];

describe('groupListings on small grids', () => {
  it('prefers cuts along Days only when they need no more listings, even over more even sizes', () => {
    // 2 data × 3 days, at most 4 variations: a Data cut gives 3 + 3, Days-only cuts give 2 + 4.
    const grouping = groupListings(plans([1, 2], [3, 5, 7]), limits({ maxVariations: 4 }), PRICING);
    expect(sizes(grouping)).toEqual([2, 4]);
    expect(grouping.listings.map((l) => tierValues(l, 0))).toEqual([
      ['1GB', '2GB'],
      ['1GB', '2GB'],
    ]);
  });

  it('cuts along Data when Days-only cuts need more listings', () => {
    // 2 data × 5 days, at most 5 variations: Data cut gives 2 listings, Days-only cuts would need 3.
    const grouping = groupListings(plans([1, 2], [1, 2, 3, 4, 5]), limits({ maxVariations: 5 }), PRICING);
    expect(sizes(grouping)).toEqual([5, 5]);
    expect(grouping.listings.map((l) => tierValues(l, 0))).toEqual([['1GB'], ['2GB']]);
  });

  it('prefers the most even sizes: 21 days at 20 values per tier split 10 + 11, not 1 + 20', () => {
    const grouping = groupListings(plans([1], range(1, 21)), limits({ maxValuesPerTier: 20 }), PRICING);
    expect(sizes(grouping)).toEqual([10, 11]);
    expect(grouping.listings.map((l) => l.title)).toEqual([
      'Singapore eSIM Data Plan 1GB, 1-10 Days',
      'Singapore eSIM Data Plan 1GB, 11-21 Days',
    ]);
  });

  it('breaks a full tie with the earliest cut', () => {
    // 5 days at 2 variations: every 3-listing split has a 1-variation listing; the cut after day 1 comes first.
    expect(sizes(groupListings(plans([1], range(1, 5)), limits({ maxVariations: 2 }), PRICING))).toEqual([1, 2, 2]);
  });

  it('cuts where the price ratio needs it on Shopee', () => {
    const products = [dataPlan(1, 3, 1), dataPlan(1, 5, 5), dataPlan(1, 7, 8)];
    const grouping = groupListings(products, LISTING_LIMITS.SHOPEE, PRICING);
    expect(grouping.listings.map((l) => [tierValues(l, 1), l.variations.map((v) => v.priceMyr)])).toEqual([
      [['3 Days'], [6]],
      [['5 Days', '7 Days'], [30, 48]],
    ]);
    expect(groupListings(products, LISTING_LIMITS.LAZADA, PRICING).listings).toHaveLength(1);
  });

  it('lists every product of a grid with a hole, in complete blocks only', () => {
    const products = plans([1, 2], [3, 5]).filter((p) => p.productCode !== 'SG-2GB-5D');
    const grouping = groupListings(products, LISTING_LIMITS.WEBSITE, PRICING);
    expect(grouping.listings.map((l) => l.variations.map((v) => v.productCode))).toEqual([['SG-1GB-3D', 'SG-2GB-3D'], ['SG-1GB-5D']]);
    for (const l of grouping.listings) expect(checkListing(l, [], LISTING_LIMITS.WEBSITE)).toEqual([]);
  });

  it('lists top-tier day passes apart: Unlimited, or the highest capped allowance', () => {
    const products = [
      ...[1, 2, 'Unlimited' as const].flatMap((perDay) => [1, 2].map((d) => dayPass('SG', perDay, d))),
      ...[1, 100].map((perDay) => dayPass('HK|MO', perDay, 1)),
    ];
    expect(groupListings(products, LISTING_LIMITS.WEBSITE, PRICING).listings.map((l) => l.title)).toEqual([
      'Hong Kong & Macau eSIM Day Pass 1GB/Day, 1 Day',
      'Hong Kong & Macau eSIM Day Pass 100GB/Day, 1 Day',
      'Singapore eSIM Day Pass 1-2GB/Day, 1-2 Days',
      'Singapore eSIM Day Pass Unlimited, 1-2 Days',
    ]);
  });

  it('names tiers Data and Days and prices variations at the default price', () => {
    const [listing] = groupListings([{ ...dataPlan(10, 7), netPriceUsd: '2.35' }], LISTING_LIMITS.WEBSITE, PRICING).listings;
    expect(listing).toEqual({
      title: 'Singapore eSIM Data Plan 10GB, 7 Days',
      tierNames: ['Data', 'Days'],
      variations: [{ productCode: 'SG-10GB-7D', tierValues: ['10GB', '7 Days'], priceMyr: 14.1 }],
    });
  });

  it('flags a product that a longer plan with the same data beats on price, and still lists it', () => {
    const products = [dataPlan(1, 5, 2.19), dataPlan(1, 7, 2.1)];
    const grouping = groupListings(products, LISTING_LIMITS.WEBSITE, PRICING);
    expect(flagProducts(products, PRICING)).toEqual([{ productCode: 'SG-1GB-5D', reason: 'Singapore Data Plan 1GB, 5 Days costs MYR 13.14, more than 7 Days at MYR 12.60' }]);
    expect(sizes(grouping)).toEqual([2]);
  });

  it('throws on two products with the same data and days, or a product that can never fit', () => {
    expect(() => groupListings([dataPlan(1, 5), { ...dataPlan(1, 5), productCode: 'X' }], LISTING_LIMITS.WEBSITE, PRICING)).toThrow(
      'X and SG-1GB-5D have the same data and days',
    );
    expect(() => groupListings([dataPlan(1, 5)], limits({ maxTierValueLength: 3 }), PRICING)).toThrow(
      'SG DATA_PLAN: a single product breaks the listing limits',
    );
  });
});
