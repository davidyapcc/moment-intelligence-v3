import { z } from 'zod';
import type { MarketplaceChannel } from './channel-adapters.js';

// Lazada's package limits (docs/research/lazada-open-platform.md); Shopee takes the same block.
const MAX_WEIGHT_KG = 40;
const MAX_DIMENSIONS_SUM_CM = 300;

const packageSchema = z
  .object({
    weightKg: z.number().positive().max(MAX_WEIGHT_KG),
    lengthCm: z.number().positive(),
    widthCm: z.number().positive(),
    heightCm: z.number().positive(),
  })
  .refine((p) => p.lengthCm + p.widthCm + p.heightCm <= MAX_DIMENSIONS_SUM_CM, {
    message: `length + width + height must be at most ${MAX_DIMENSIONS_SUM_CM} cm`,
  });

const shopeeDefaultsSchema = z.object({
  /** Leaf category_id. */
  categoryId: z.number().int().positive(),
  /** 0 = No Brand. */
  brandId: z.number().int().nonnegative(),
  /** logistic_id enabled on every item; Shopee has no virtual-goods option. */
  logisticId: z.number().int().positive(),
  package: packageSchema,
  /** JPG/PNG (<= 10 MB) uploaded once per process with media_space/upload_image; relative to the api folder. */
  imagePath: z.string().min(1),
});

const lazadaDefaultsSchema = z.object({
  /** Leaf PrimaryCategory. */
  categoryId: z.number().int().positive(),
  brandId: z.number().int().nonnegative(),
  package: packageSchema,
  /** A Lazada-hosted URL from /image/migrate or /image/upload. */
  imageUrl: z.url(),
});

export type ShopeeListingDefaults = z.infer<typeof shopeeDefaultsSchema>;
export type LazadaListingDefaults = z.infer<typeof lazadaDefaultsSchema>;

/** Fields we do not model, sent with every listing (ADR 0010 rule 3). */
export interface ListingDefaults {
  SHOPEE: ShopeeListingDefaults;
  LAZADA: LazadaListingDefaults;
}

export function parseListingDefaults(source: Record<MarketplaceChannel, unknown>): ListingDefaults {
  return { SHOPEE: shopeeDefaultsSchema.parse(source.SHOPEE), LAZADA: lazadaDefaultsSchema.parse(source.LAZADA) };
}

const ESIM_PACKAGE = { weightKg: 0.01, lengthCm: 10, widthCm: 10, heightCm: 1 };

// shortcut: placeholder ids, no real shop exists; take the real ones from the seller's account
// (category and brand lists, enabled logistics, a product image) and move them to env or the
// database when a shop is connected.
export const LISTING_DEFAULTS: ListingDefaults = parseListingDefaults({
  SHOPEE: { categoryId: 100001, brandId: 0, logisticId: 100001, package: ESIM_PACKAGE, imagePath: 'assets/shopee-listing.png' },
  LAZADA: {
    categoryId: 100001,
    brandId: 0,
    package: ESIM_PACKAGE,
    imageUrl: 'https://my-live.slatic.net/placeholder.jpg',
  },
});
