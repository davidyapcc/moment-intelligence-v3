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
      variations: [
        variation('A', ['3GB', '7 Days']),
        variation('B', ['1GB', '7 Days']),
        variation('C', ['3GB', '1 Day']),
        variation('D', ['1GB', '1 Day']),
      ],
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
        [1, 1],
      ],
    });
  });

  it('accepts the limits exactly: 20 options in a tier, 50 combinations, a 7x price gap in whole cents', () => {
    expect(() => shopeeTiers(grid(1, 20))).not.toThrow();
    expect(() => shopeeTiers(grid(5, 10))).not.toThrow();
    expect(() => shopeeTiers(withPrice(grid(2, 20), 0, '70.00'))).not.toThrow();
    // Real catalogue prices exactly 7x apart, which a float comparison refuses.
    expect(() => shopeeTiers(withPrice(withPrice(grid(1, 2), 0, '9.12'), 1, '63.84'))).not.toThrow();
  });

  it('refuses what the shared Shopee limits refuse, permanently, naming every problem', () => {
    const error = refusal(withPrice(grid(3, 21), 1, '70.01'));
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/^Listing "Japan eSIM" breaks Shopee's limits: /);
    expect(error.message).toMatch(/21 Days values, limit 20/);
    expect(error.message).toMatch(/63 variations, limit 50/);
    expect(error.message).toMatch(/more than 7× the lowest/);
  });

  it('refuses an incomplete grid, which Shopee would count in full', () => {
    const draft = grid(6, 9);
    expect(refusal({ ...draft, variations: draft.variations.slice(0, 50) }).message).toMatch(/incomplete grid: 50 of 54/);
  });

  it('refuses no tiers, duplicate or bad seller SKUs and an empty listing', () => {
    expect(refusal({ ...grid(1, 1), tierNames: [], variations: [variation('A', [])] }).message).toMatch(/no tiers/);
    expect(refusal({ ...grid(1, 1), tierNames: ['A', 'B', 'C'] }).message).toMatch(/3 tiers, limit 2/);
    expect(refusal({ ...grid(1, 1), variations: [variation('A', ['1GB', '1 Day']), variation('A', ['2GB', '1 Day'])] }).message).toMatch(
      /same seller SKU/,
    );
    expect(refusal({ ...grid(1, 1), variations: [variation('x'.repeat(101), ['1GB', '1 Day'])] }).message).toMatch(/1 to 100 characters/);
    expect(refusal({ ...grid(1, 1), variations: [] }).message).toMatch(/no variations/);
  });
});
