import { checkListing, LISTING_LIMITS } from '../../listings/listing-limits.js';
import type { ListingDraft, PriceUpdate } from '../channel-adapters.js';
import type { LazadaListingDefaults } from '../listing-defaults.js';
import { LazadaError } from './lazada-client.js';

// Checks only Lazada needs on top of LISTING_LIMITS.LAZADA (ADR 0008): DOC 120949 and DOC 120259.
const MAX_TITLE_LENGTH = 255;
const FORBIDDEN_CHARACTERS = /["^~<>|]/;
const PRICE = /^\d+(\.\d{1,2})?$/;
// shortcut: a fixed stock, since eSIMs are bought from the provider per order; track real stock if the provider ever caps it.
const LISTED_QUANTITY = 999;
/** Lazada recommends at most 20 SKUs per /product/price_quantity/update call (50 allowed). */
export const PRICE_BATCH_SIZE = 20;

/** Refuses a listing Lazada would reject, before any call is made. Throws a permanent LazadaError. */
export function checkLazadaListing(listing: ListingDraft): void {
  const problems = [...checkListing(listing, [], LISTING_LIMITS.LAZADA), ...lazadaOnlyProblems(listing)];
  if (problems.length > 0) {
    throw new LazadaError(`Listing "${listing.title}" breaks Lazada's limits: ${problems.join('; ')}`, false, 'LISTING_LIMITS');
  }
}

function lazadaOnlyProblems({ title, tierNames, variations }: ListingDraft): string[] {
  const problems: string[] = [];
  if (title.trim() === '' || title.length > MAX_TITLE_LENGTH) problems.push(`title must be 1-${MAX_TITLE_LENGTH} characters`);
  if (new Set(tierNames).size !== tierNames.length) problems.push('tier names repeat');
  for (const text of new Set([...tierNames, ...variations.flatMap((v) => v.tierValues)])) {
    if (text.trim() === '') problems.push('a tier name or value is empty');
    if (FORBIDDEN_CHARACTERS.test(text)) problems.push(`"${text}" contains one of " ^ ~ < > |`);
  }
  const sellerSkus = new Set<string>();
  for (const v of variations) {
    if (!isPrice(v.priceMyr)) problems.push(`${v.sellerSku} has price "${v.priceMyr}"`);
    if (sellerSkus.has(v.sellerSku)) problems.push(`seller SKU ${v.sellerSku} repeats`);
    sellerSkus.add(v.sellerSku);
  }
  return problems;
}

/** Refuses prices Lazada would reject (not a positive decimal with at most 2 places), before any call. */
export function checkPrices(prices: PriceUpdate[]): void {
  const bad = prices.filter((p) => !isPrice(p.priceMyr)).map((p) => `${p.sellerSku} "${p.priceMyr}"`);
  if (bad.length > 0) throw new LazadaError(`Invalid prices: ${bad.join(', ')}`, false, 'INVALID_PRICE');
}

function isPrice(value: string): boolean {
  return PRICE.test(value) && Number(value) > 0;
}

/**
 * The JSON `payload` of /product/create, or of /product/update when `skuIds` (by SellerSku) holds
 * the ids of SKUs already on the item. Custom variations, one saleProp per SKU (DOC 120949). An
 * update that adds SKUs names one already on the item as `AssociatedSku` (DOC 120259, UpdateProduct CASE1).
 */
export function productPayload(listing: ListingDraft, defaults: LazadaListingDefaults, skuIds?: Map<string, string>): string {
  const { package: pkg } = defaults;
  const skus = listing.variations.map((v) => {
    const skuId = skuIds?.get(v.sellerSku);
    return {
      ...(skuId && { SkuId: skuId }),
      SellerSku: v.sellerSku,
      quantity: LISTED_QUANTITY,
      price: v.priceMyr,
      package_weight: pkg.weightKg,
      package_length: pkg.lengthCm,
      package_width: pkg.widthCm,
      package_height: pkg.heightCm,
      saleProp: Object.fromEntries(listing.tierNames.map((name, tier) => [name, v.tierValues[tier]])),
    };
  });
  const isAddingSkus = skuIds !== undefined && listing.variations.some((v) => !skuIds.has(v.sellerSku));
  const associatedSku = isAddingSkus ? skuIds.keys().next().value : undefined;
  const product = {
    ...(listing.externalItemId !== null && { ItemId: listing.externalItemId }),
    ...(associatedSku !== undefined && { AssociatedSku: associatedSku }),
    PrimaryCategory: defaults.categoryId,
    Images: { Image: [defaults.imageUrl] },
    Attributes: { name: listing.title, description: listing.description, brand_id: defaults.brandId },
    variation: variationBlock(listing),
    Skus: { Sku: skus },
  };
  return JSON.stringify({ Request: { Product: product } });
}

/**
 * The /product/sku/remove payload: the item and the SKUs to drop. No `variation` block: there it
 * names sales attributes to delete, not the SKUs' (DOC 120259, RemoveSKU).
 */
export function removeSkusPayload(externalItemId: string, skuIds: string[]): string {
  return JSON.stringify({ Request: { Product: { ItemId: externalItemId, Skus: { Sku: skuIds.map((SkuId) => ({ SkuId })) } } } });
}

/** /product/price_quantity/update payloads, at most PRICE_BATCH_SIZE SKUs each. */
export function pricePayloads(externalItemId: string, prices: PriceUpdate[]): string[] {
  const payloads: string[] = [];
  for (let start = 0; start < prices.length; start += PRICE_BATCH_SIZE) {
    const Sku = prices.slice(start, start + PRICE_BATCH_SIZE).map((p) => ({
      ItemId: externalItemId,
      SkuId: p.externalSkuId,
      SellerSku: p.sellerSku,
      Price: p.priceMyr,
    }));
    payloads.push(JSON.stringify({ Request: { Product: { Skus: { Sku } } } }));
  }
  return payloads;
}

function variationBlock({ tierNames, variations }: ListingDraft): Record<string, unknown> {
  return Object.fromEntries(
    tierNames.map((name, tier) => [
      `variation${tier + 1}`,
      { name, hasImage: false, customize: true, options: { option: [...new Set(variations.map((v) => v.tierValues[tier]))] } },
    ]),
  );
}
