import type { ListingDraft, PriceUpdate } from '../channel-adapters.js';
import type { LazadaListingDefaults } from '../listing-defaults.js';
import { LazadaError } from './lazada-client.js';

// Lazada's custom sales attribute limits (DOC 120259, ADR 0008) and the brief's 60 variations.
const MAX_TIERS = 2;
const MAX_VALUES_PER_TIER = 50;
const MAX_VARIATIONS = 60;
const MAX_TIER_NAME_LENGTH = 15;
const MAX_TIER_VALUE_LENGTH = 20;
const MAX_TITLE_LENGTH = 255;
const FORBIDDEN_CHARACTERS = /["^~<>|]/;
const PRICE = /^\d+(\.\d{1,2})?$/;
// shortcut: a fixed stock, since eSIMs are bought from the provider per order; track real stock if the provider ever caps it.
const LISTED_QUANTITY = 999;
/** Lazada recommends at most 20 SKUs per /product/price_quantity/update call (50 allowed). */
export const PRICE_BATCH_SIZE = 20;

/** Refuses a listing Lazada would reject, before any call is made. Throws a permanent LazadaError. */
export function checkLazadaListing(listing: ListingDraft): void {
  const problems = listingProblems(listing);
  if (problems.length > 0) {
    throw new LazadaError(`Listing "${listing.title}" breaks Lazada's limits: ${problems.join('; ')}`, false, 'LISTING_LIMITS');
  }
}

function listingProblems({ title, tierNames, variations }: ListingDraft): string[] {
  const problems: string[] = [];
  if (title.trim() === '' || title.length > MAX_TITLE_LENGTH) problems.push(`title must be 1-${MAX_TITLE_LENGTH} characters`);
  if (tierNames.length < 1 || tierNames.length > MAX_TIERS) problems.push(`needs 1-${MAX_TIERS} tiers, has ${tierNames.length}`);
  if (new Set(tierNames).size !== tierNames.length) problems.push('tier names repeat');
  if (variations.length < 1 || variations.length > MAX_VARIATIONS) {
    problems.push(`needs 1-${MAX_VARIATIONS} variations, has ${variations.length}`);
  }

  for (const name of tierNames) problems.push(...textProblems('tier name', name, MAX_TIER_NAME_LENGTH));
  tierNames.forEach((name, tier) => {
    const values = new Set(variations.map((v) => v.tierValues[tier] ?? ''));
    if (values.size > MAX_VALUES_PER_TIER) problems.push(`tier "${name}" has ${values.size} values, at most ${MAX_VALUES_PER_TIER}`);
    for (const value of values) problems.push(...textProblems(`"${name}" value`, value, MAX_TIER_VALUE_LENGTH));
  });

  const combinations = new Set<string>();
  const sellerSkus = new Set<string>();
  for (const v of variations) {
    if (v.tierValues.length !== tierNames.length) problems.push(`${v.sellerSku} has ${v.tierValues.length} tier values for ${tierNames.length} tiers`);
    if (!isPrice(v.priceMyr)) problems.push(`${v.sellerSku} has price "${v.priceMyr}"`);
    const combination = JSON.stringify(v.tierValues);
    if (combinations.has(combination)) problems.push(`two variations are ${v.tierValues.join(' / ')}`);
    if (sellerSkus.has(v.sellerSku)) problems.push(`seller SKU ${v.sellerSku} repeats`);
    combinations.add(combination);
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

function textProblems(what: string, text: string, maxLength: number): string[] {
  const problems: string[] = [];
  if (text.trim() === '' || text.length > maxLength) problems.push(`${what} "${text}" must be 1-${maxLength} characters`);
  if (FORBIDDEN_CHARACTERS.test(text)) problems.push(`${what} "${text}" contains one of " ^ ~ < > |`);
  return problems;
}

/**
 * The JSON `payload` of /product/create, or of /product/update when `skuIds` (by SellerSku) holds
 * the ids of SKUs already on the item. Custom variations, one saleProp per SKU (DOC 120949).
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
  const product = {
    ...(listing.externalItemId !== null && { ItemId: listing.externalItemId }),
    PrimaryCategory: defaults.categoryId,
    Images: { Image: [defaults.imageUrl] },
    Attributes: { name: listing.title, description: listing.description, brand_id: defaults.brandId },
    variation: variationBlock(listing),
    Skus: { Sku: skus },
  };
  return JSON.stringify({ Request: { Product: product } });
}

/** The /product/sku/remove payload: the item, its variation names and the SKUs to drop. */
export function removeSkusPayload(listing: ListingDraft & { externalItemId: string }, skuIds: string[]): string {
  const product = {
    ItemId: listing.externalItemId,
    variation: variationBlock(listing),
    Skus: { Sku: skuIds.map((SkuId) => ({ SkuId })) },
  };
  return JSON.stringify({ Request: { Product: product } });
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
