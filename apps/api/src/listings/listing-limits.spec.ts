import { checkListing, LISTING_LIMITS, type ListingShape } from './listing-limits.js';

const listing = (...cells: [string, string][]): ListingShape => ({
  tierNames: ['Data', 'Days'],
  variations: cells.map((tierValues) => ({ tierValues })),
});
const twoByTwo = listing(['1GB', '3 Days'], ['1GB', '5 Days'], ['3GB', '3 Days'], ['3GB', '5 Days']);

describe('checkListing', () => {
  it('passes a complete grid within the limits', () => {
    expect(checkListing(twoByTwo, [2, 3, 4, 14], LISTING_LIMITS.SHOPEE)).toEqual([]);
  });

  it('allows exactly 7× on Shopee in whole cents and rejects a cent more', () => {
    expect(checkListing(twoByTwo, [2.01, 3, 4, 14.07], LISTING_LIMITS.SHOPEE)).toEqual([]);
    expect(checkListing(twoByTwo, [2.01, 3, 4, 14.08], LISTING_LIMITS.SHOPEE)).toEqual([
      'highest price 14.08 is more than 7× the lowest 2.01',
    ]);
  });

  it('rejects a price that is not a number on Shopee', () => {
    expect(checkListing(twoByTwo, [Number.NaN, 100], LISTING_LIMITS.SHOPEE)).toEqual(['a price is not a number']);
  });

  it('ignores the price ratio on Lazada and the website', () => {
    expect(checkListing(twoByTwo, [1, 100], LISTING_LIMITS.LAZADA)).toEqual([]);
    expect(checkListing(twoByTwo, [1, 100], LISTING_LIMITS.WEBSITE)).toEqual([]);
  });

  it('rejects a grid with a missing combination or a repeated one', () => {
    const missing = listing(['1GB', '3 Days'], ['1GB', '5 Days'], ['3GB', '3 Days']);
    expect(checkListing(missing, [], LISTING_LIMITS.WEBSITE)).toEqual(['incomplete grid: 3 of 4 combinations']);
    const repeated = listing(['1GB', '3 Days'], ['1GB', '3 Days']);
    expect(checkListing(repeated, [], LISTING_LIMITS.WEBSITE)).toEqual(['two variations share the same tier values']);
  });

  it('counts values per tier and variations against the limits', () => {
    const days21 = listing(...Array.from({ length: 21 }, (_, i): [string, string] => ['1GB', `${i + 1} Days`]));
    expect(checkListing(days21, [], LISTING_LIMITS.SHOPEE)).toEqual(['21 Days values, limit 20']);
    const grid = listing(
      ...['1GB', '2GB', '3GB'].flatMap((data) => Array.from({ length: 17 }, (_, i): [string, string] => [data, `${i + 1} Days`])),
    );
    expect(checkListing(grid, [], LISTING_LIMITS.SHOPEE)).toEqual(['51 variations, limit 50']);
    expect(checkListing(grid, [], LISTING_LIMITS.LAZADA)).toEqual([]);
  });

  it('checks tier count, Lazada name lengths and that every variation has one value per tier', () => {
    expect(checkListing({ tierNames: ['A', 'B', 'C'], variations: [{ tierValues: ['a', 'b', 'c'] }] }, [], LISTING_LIMITS.SHOPEE)).toEqual([
      '3 tiers, limit 2',
    ]);
    const long = { tierNames: ['Data allowance per day'], variations: [{ tierValues: ['Unlimited high-speed data'] }] };
    expect(checkListing(long, [], LISTING_LIMITS.LAZADA)).toEqual([
      'tier name "Data allowance per day" longer than 15',
      'Data allowance per day value "Unlimited high-speed data" longer than 20',
    ]);
    expect(checkListing(listing(['1GB', '3 Days']), [], LISTING_LIMITS.LAZADA)).toEqual([]);
    expect(checkListing({ tierNames: ['Data', 'Days'], variations: [{ tierValues: ['1GB'] }] }, [], LISTING_LIMITS.WEBSITE)).toEqual([
      'a variation does not have one value per tier',
    ]);
    expect(checkListing({ tierNames: ['Data'], variations: [] }, [], LISTING_LIMITS.WEBSITE)).toEqual(['listing has no variations']);
  });
});
