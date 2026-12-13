import type { ListingDraft, ListingVariationDraft } from '../channel-adapters.js';
import { ShopeeError } from './shopee-client.js';
import { shopeeTiers } from './shopee-listing-limits.js';

const variation = (sellerSku: string, tierValues: string[], priceMyr = '10.00'): ListingVariationDraft => ({
  sellerSku,
  externalSkuId: null,
  tierValues,
  priceMyr,
});

/** A full grid of `data` x `days` options, all priced 10.00. */
function grid(data: number, days: number): ListingDraft {
  const variations = Array.from({ length: data * days }, (_, i) =>
    variation(`SKU-${i}`, [`${Math.floor(i / days) + 1}GB`, `${(i % days) + 1} Days`]),
  );
  return { externalItemId: null, title: 'Japan eSIM', description: 'd', tierNames: ['Data', 'Days'], variations };
}

const withPrice = (draft: ListingDraft, index: number, priceMyr: string): ListingDraft => ({
  ...draft,
  variations: draft.variations.map((v, i) => (i === index ? { ...v, priceMyr } : v)),
});

const refusal = (draft: ListingDraft): ShopeeError => {
  try {
    shopeeTiers(draft);
  } catch (error) {
    if (error instanceof ShopeeError) return error;
  }
  throw new Error('expected a ShopeeError');
};

describe('shopeeTiers', () => {
  it('lists each tier\'s options in order of first appearance and indexes every variation', () => {
    const draft = {
      ...grid(1, 1),
      variations: [variation('A', ['3GB', '7 Days']), variation('B', ['1GB', '7 Days']), variation('C', ['3GB', '1 Day'])],
    };

    expect(shopeeTiers(draft)).toEqual({
      options: [
        ['3GB', '1GB'],
        ['7 Days', '1 Day'],
      ],
      tierIndex: [
        [0, 0],
        [1, 0],
        [0, 1],
      ],
    });
  });

  it('accepts the limits exactly: 20 options in a tier, 50 combinations, a 7x price gap', () => {
    expect(() => shopeeTiers(grid(1, 20))).not.toThrow();
    expect(() => shopeeTiers(grid(5, 10))).not.toThrow();
    expect(() => shopeeTiers(withPrice(grid(2, 20), 0, '70.00'))).not.toThrow();
  });

  it('refuses 21 options in a tier and more than 50 combinations, permanently', () => {
    const error = refusal(grid(3, 21));
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/tier "Days" has 21 options \(max 20\)/);
    expect(error.message).toMatch(/63 combinations \(max 50\)/);
    expect(refusal(grid(3, 17)).message).toMatch(/51 combinations/);
  });

  it('counts the whole grid, even when some combinations are left out', () => {
    const draft = grid(6, 9);
    expect(refusal({ ...draft, variations: draft.variations.slice(0, 50) }).message).toMatch(/54 combinations/);
  });

  it('refuses a price gap over 7x', () => {
    expect(refusal(withPrice(grid(1, 2), 1, '70.01')).message).toMatch(/over 7x/);
  });

  it('refuses more than 2 tiers, mismatched tier values, duplicates, bad SKUs and prices', () => {
    expect(refusal({ ...grid(1, 1), tierNames: ['A', 'B', 'C'] }).message).toMatch(/1 to 2 tiers, has 3/);
    expect(refusal({ ...grid(1, 1), variations: [variation('A', ['1GB'])] }).message).toMatch(/A has 1 tier values for 2 tiers/);
    expect(refusal({ ...grid(1, 1), variations: [variation('A', ['1GB', '1 Day']), variation('B', ['1GB', '1 Day'])] }).message).toMatch(
      /same tier values/,
    );
    expect(refusal({ ...grid(1, 1), variations: [variation('A', ['1GB', '1 Day']), variation('A', ['2GB', '1 Day'])] }).message).toMatch(
      /same seller SKU/,
    );
    expect(refusal({ ...grid(1, 1), variations: [variation('x'.repeat(101), ['1GB', '1 Day'])] }).message).toMatch(/1 to 100 characters/);
    expect(refusal({ ...grid(1, 1), variations: [variation('A', ['1GB', '1 Day'], '0.00')] }).message).toMatch(/above 0/);
    expect(refusal({ ...grid(1, 1), variations: [] }).message).toMatch(/no variations/);
  });
});
