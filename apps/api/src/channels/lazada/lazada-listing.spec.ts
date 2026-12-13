import type { ListingDraft, ListingVariationDraft } from '../channel-adapters.js';
import { LISTING_DEFAULTS } from '../listing-defaults.js';
import { LazadaError } from './lazada-client.js';
import { checkLazadaListing, pricePayloads, productPayload, removeSkusPayload } from './lazada-listing.js';

const variation = (data: string, days: string, price = '10.00'): ListingVariationDraft => ({
  sellerSku: `CKH-${data}-${days}`,
  externalSkuId: null,
  tierValues: [data, days],
  priceMyr: price,
});

/** A full grid of `dataCount` data values × `dayCount` day counts. */
const grid = (dataCount: number, dayCount: number): ListingDraft => ({
  externalItemId: null,
  title: 'Japan eSIM Day Pass 1GB/Day-3GB/Day, 1-30 Days',
  description: 'Travel eSIM',
  tierNames: ['Data', 'Days'],
  variations: Array.from({ length: dataCount }, (_, d) =>
    Array.from({ length: dayCount }, (_, n) => variation(`${d + 1}GB/Day`, `${n + 1} Days`)),
  ).flat(),
});

const problemsOf = (listing: ListingDraft): string => {
  try {
    checkLazadaListing(listing);
    return '';
  } catch (error) {
    expect(error).toBeInstanceOf(LazadaError);
    expect((error as LazadaError).retryable).toBe(false);
    return (error as Error).message;
  }
};

describe('checkLazadaListing', () => {
  it('accepts 60 variations over two tiers', () => {
    expect(problemsOf(grid(2, 30))).toBe('');
  });

  it('refuses more than 60 variations', () => {
    expect(problemsOf(grid(3, 21))).toMatch(/1-60 variations, has 63/);
  });

  it('refuses more than 50 values in one tier', () => {
    expect(problemsOf(grid(1, 51))).toMatch(/"Days" has 51 values/);
  });

  it('refuses a third tier and a listing without tiers', () => {
    const listing = grid(1, 2);
    expect(problemsOf({ ...listing, tierNames: ['Data', 'Days', 'Speed'] })).toMatch(/1-2 tiers, has 3/);
    expect(problemsOf({ ...listing, tierNames: [] })).toMatch(/1-2 tiers, has 0/);
  });

  it('refuses tier names over 15 and values over 20 characters', () => {
    const listing = grid(1, 1);
    expect(problemsOf({ ...listing, tierNames: ['Data allowance!!', 'Days'] })).toMatch(/tier name "Data allowance!!" must be 1-15/);
    expect(problemsOf({ ...listing, variations: [variation('Unlimited (fair use)!', '1 Day')] })).toMatch(/must be 1-20 characters/);
  });

  it('refuses the characters Lazada forbids', () => {
    for (const bad of ['"', '^', '~', '<', '>', '|']) {
      expect(problemsOf({ ...grid(1, 1), variations: [variation(`1GB${bad}Day`, '1 Day')] })).toMatch(/contains one of/);
    }
  });

  it('refuses repeated combinations, repeated seller SKUs, missing tier values and bad prices', () => {
    const [a, b] = grid(1, 2).variations;
    expect(problemsOf({ ...grid(1, 2), variations: [a!, { ...b!, tierValues: a!.tierValues }] })).toMatch(/two variations are 1GB\/Day \/ 1 Days/);
    expect(problemsOf({ ...grid(1, 2), variations: [a!, { ...b!, sellerSku: a!.sellerSku }] })).toMatch(/seller SKU .* repeats/);
    expect(problemsOf({ ...grid(1, 2), variations: [a!, { ...b!, tierValues: ['1GB/Day'] }] })).toMatch(/has 1 tier values for 2 tiers/);
    expect(problemsOf({ ...grid(1, 2), variations: [a!, { ...b!, priceMyr: '0.00' }] })).toMatch(/has price "0.00"/);
    expect(problemsOf({ ...grid(1, 2), variations: [a!, { ...b!, priceMyr: '10.999' }] })).toMatch(/has price "10.999"/);
  });

  it('lists every problem at once', () => {
    expect(problemsOf({ ...grid(3, 21), tierNames: ['Data allowance!!', 'Days'] })).toMatch(/must be 1-15[\s\S]*1-60 variations|1-60 variations[\s\S]*must be 1-15/);
  });
});

describe('payloads', () => {
  it('builds /product/create with custom variations, a saleProp per SKU and the configured fields', () => {
    const listing = grid(1, 2);
    const product = JSON.parse(productPayload(listing, LISTING_DEFAULTS.LAZADA)).Request.Product;

    expect(product).toEqual({
      PrimaryCategory: LISTING_DEFAULTS.LAZADA.categoryId,
      Images: { Image: [LISTING_DEFAULTS.LAZADA.imageUrl] },
      Attributes: { name: listing.title, description: 'Travel eSIM', brand_id: 0 },
      variation: {
        variation1: { name: 'Data', hasImage: false, customize: true, options: { option: ['1GB/Day'] } },
        variation2: { name: 'Days', hasImage: false, customize: true, options: { option: ['1 Days', '2 Days'] } },
      },
      Skus: {
        Sku: listing.variations.map((v) => ({
          SellerSku: v.sellerSku,
          quantity: 999,
          price: '10.00',
          package_weight: 0.01,
          package_length: 10,
          package_width: 10,
          package_height: 1,
          saleProp: { Data: v.tierValues[0], Days: v.tierValues[1] },
        })),
      },
    });
  });

  it('builds /product/update with the item id and the ids of SKUs already on it', () => {
    const listing = { ...grid(1, 2), externalItemId: '555' };
    const skuIds = new Map([[listing.variations[0]!.sellerSku, '9001']]);
    const product = JSON.parse(productPayload(listing, LISTING_DEFAULTS.LAZADA, skuIds)).Request.Product;

    expect(product.ItemId).toBe('555');
    expect(product.Skus.Sku.map((s: { SkuId?: string }) => s.SkuId)).toEqual(['9001', undefined]);
  });

  it('builds /product/sku/remove with the item, its variation names and the SKU ids', () => {
    const product = JSON.parse(removeSkusPayload({ ...grid(1, 1), externalItemId: '555' }, ['1', '2'])).Request.Product;

    expect(product).toMatchObject({ ItemId: '555', Skus: { Sku: [{ SkuId: '1' }, { SkuId: '2' }] } });
    expect(Object.keys(product.variation)).toEqual(['variation1', 'variation2']);
  });

  it('splits price updates into calls of at most 20 SKUs', () => {
    const prices = Array.from({ length: 45 }, (_, i) => ({ externalSkuId: `${i}`, sellerSku: `S${i}`, priceMyr: '9.90' }));
    const payloads = pricePayloads('555', prices).map((p) => JSON.parse(p).Request.Product.Skus.Sku);

    expect(payloads.map((skus) => skus.length)).toEqual([20, 20, 5]);
    expect(payloads[2][4]).toEqual({ ItemId: '555', SkuId: '44', SellerSku: 'S44', Price: '9.90' });
  });
});
