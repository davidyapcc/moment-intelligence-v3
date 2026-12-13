import { readFileSync } from 'node:fs';
import { CATALOGUE_FILE } from '../catalogue/import-catalogue.js';
import { normaliseCatalogue } from '../catalogue/normalise-catalogue.js';
import { CHANNELS, checkListing, LISTING_LIMITS } from './listing-limits.js';
import { flagProducts, groupListings, type GroupableProduct } from './group-listings.js';

// The rule over the full 570-product provider catalogue, at the seeded pricing (markup 1.5, 4.00 MYR per USD).

const PRICING = { markup: 1.5, fxRateUsdMyr: 4 };
const { products } = normaliseCatalogue((JSON.parse(readFileSync(CATALOGUE_FILE, 'utf8')) as { data: unknown }).data);
const byCode = new Map(products.map((p) => [p.productCode, p]));
const groupings = Object.fromEntries(CHANNELS.map((c) => [c, groupListings(products, LISTING_LIMITS[c], PRICING)]));

const dataKey = (p: GroupableProduct): number => (p.isUnlimited ? Number.POSITIVE_INFINITY : (p.dataPerDayMb ?? p.dataTotalMb!));
const isTopTier = (p: GroupableProduct): boolean => p.isUnlimited || p.dataPerDayMb === 100 * 1024;
const gridOf = (p: GroupableProduct): string => JSON.stringify([p.countryGroup, p.type, isTopTier(p)]);
const sortedUnique = (values: number[]): number[] => [...new Set(values)].toSorted((a, b) => a - b);

/** True when `values` are neighbours in `all`, i.e. a run of the grid's values with none skipped. */
const isRunOf = (values: number[], all: number[]): boolean => {
  const start = all.indexOf(values[0]!);
  return start >= 0 && values.every((v, i) => all[start + i] === v);
};

describe('groupListings over the full catalogue', () => {
  it('uses the catalogue of 570 products', () => {
    expect(products).toHaveLength(570);
  });

  it('gives 36 Shopee, 16 Lazada and 15 website listings', () => {
    expect(Object.fromEntries(CHANNELS.map((c) => [c, groupings[c]!.listings.length]))).toEqual({ SHOPEE: 36, LAZADA: 16, WEBSITE: 15 });
  });

  it.each(CHANNELS)('lists every product exactly once on %s, each variation mapping to one product', (channel) => {
    const codes = groupings[channel]!.listings.flatMap((l) => l.variations.map((v) => v.productCode));
    expect(codes.toSorted()).toEqual(products.map((p) => p.productCode).toSorted());
  });

  it('keeps every Shopee listing within 2 tiers, 20 values per tier, 50 variations and 7× highest ÷ lowest price', () => {
    for (const listing of groupings.SHOPEE!.listings) {
      const prices = listing.variations.map((v) => v.priceMyr);
      expect(listing.tierNames.length).toBeLessThanOrEqual(2);
      for (const tier of [0, 1]) expect(new Set(listing.variations.map((v) => v.tierValues[tier])).size).toBeLessThanOrEqual(20);
      expect(listing.variations.length).toBeLessThanOrEqual(50);
      expect(Math.max(...prices)).toBeLessThanOrEqual(7 * Math.min(...prices));
    }
  });

  it('keeps every Lazada listing within 2 tiers, 50 values per tier, 60 variations and 15/20-character names', () => {
    for (const listing of groupings.LAZADA!.listings) {
      expect(listing.tierNames.length).toBeLessThanOrEqual(2);
      for (const tier of [0, 1]) expect(new Set(listing.variations.map((v) => v.tierValues[tier])).size).toBeLessThanOrEqual(50);
      expect(listing.variations.length).toBeLessThanOrEqual(60);
      for (const name of listing.tierNames) expect(name.length).toBeLessThanOrEqual(15);
      for (const v of listing.variations) for (const value of v.tierValues) expect(value.length).toBeLessThanOrEqual(20);
    }
  });

  it('gives one website listing per grid', () => {
    expect(groupings.WEBSITE!.listings).toHaveLength(new Set(products.map(gridOf)).size);
  });

  it.each(CHANNELS)('builds every %s listing as a complete block of one grid that passes checkListing', (channel) => {
    for (const listing of groupings[channel]!.listings) {
      const members = listing.variations.map((v) => byCode.get(v.productCode)!);
      // One grid per listing: so top-tier day passes never share a listing with other day passes.
      expect(new Set(members.map(gridOf)).size).toBe(1);
      const grid = products.filter((p) => gridOf(p) === gridOf(members[0]!));
      expect(isRunOf(sortedUnique(members.map(dataKey)), sortedUnique(grid.map(dataKey)))).toBe(true);
      expect(isRunOf(sortedUnique(members.map((p) => p.days)), sortedUnique(grid.map((p) => p.days)))).toBe(true);
      const prices = listing.variations.map((v) => v.priceMyr);
      expect(checkListing(listing, prices, LISTING_LIMITS[channel])).toEqual([]);
    }
  });

  it('prices each variation at netPriceUsd × 1.5 × 4.00, rounded to the cent', () => {
    for (const v of groupings.SHOPEE!.listings.flatMap((l) => l.variations)) {
      expect(v.priceMyr).toBe(Math.round(Number(byCode.get(v.productCode)!.netPriceUsd) * 600) / 100);
    }
  });

  it('flags only the China 1GB data plan for 5 days, which costs more than 7 days', () => {
    const [flagged, ...rest] = flagProducts(products, PRICING);
    expect(rest).toEqual([]);
    expect(byCode.get(flagged!.productCode)).toMatchObject({ countryGroup: 'CN', type: 'DATA_PLAN', dataTotalMb: 1024, days: 5 });
    expect(flagged!.reason).toBe('China Data Plan 1GB, 5 Days costs MYR 8.76, more than 7 Days at MYR 8.40');
  });

  it('is deterministic: reversed or shuffled input gives the same listings', () => {
    const shuffled = products.map((p, i) => [(i * 7919) % 571, p] as const).toSorted(([a], [b]) => a - b).map(([, p]) => p);
    for (const input of [products.toReversed(), shuffled]) {
      expect(groupListings(input, LISTING_LIMITS.SHOPEE, PRICING)).toEqual(groupings.SHOPEE);
    }
  });
});
