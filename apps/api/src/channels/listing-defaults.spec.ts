import { LISTING_DEFAULTS, parseListingDefaults } from './listing-defaults.js';

describe('listing defaults', () => {
  it('ships placeholder values that pass validation, with Shopee "No Brand"', () => {
    expect(LISTING_DEFAULTS.SHOPEE.brandId).toBe(0);
    expect(LISTING_DEFAULTS.LAZADA.imageUrl).toMatch(/^https:/);
  });

  it('rejects a package over Lazada limits', () => {
    const oversized = { weightKg: 1, lengthCm: 150, widthCm: 100, heightCm: 60 };
    const source = {
      SHOPEE: { ...LISTING_DEFAULTS.SHOPEE, package: oversized },
      LAZADA: LISTING_DEFAULTS.LAZADA,
    };

    expect(() => parseListingDefaults(source)).toThrow(/at most 300 cm/);
  });

  it('rejects a missing image reference', () => {
    const { imagePath: _, ...withoutImage } = LISTING_DEFAULTS.SHOPEE;

    expect(() => parseListingDefaults({ SHOPEE: withoutImage, LAZADA: LISTING_DEFAULTS.LAZADA })).toThrow(/imagePath/);
  });
});
