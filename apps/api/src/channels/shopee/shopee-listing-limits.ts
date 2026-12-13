import { checkListing, LISTING_LIMITS } from '../../listings/listing-limits.js';
import type { ListingDraft } from '../channel-adapters.js';
import { ShopeeError } from './shopee-client.js';

const MAX_MODEL_SKU_LENGTH = 100;

/** A draft's tiers as Shopee wants them: each tier's options, and each variation's index into them. */
export interface ShopeeTiers {
  /** Options per tier, in the order they first appear in the draft. */
  options: string[][];
  /** Per variation (same order as the draft), its option index in each tier. */
  tierIndex: number[][];
}

/**
 * Builds the tiers of a listing, or throws a permanent ShopeeError naming every Shopee limit it
 * breaks, so a listing Shopee would refuse never reaches the API. The listing limits are the
 * grouping's own (ADR 0008); only what a model needs on top of them is checked here.
 */
export function shopeeTiers(draft: ListingDraft): ShopeeTiers {
  const prices = draft.variations.map((variation) => Number(variation.priceMyr));
  const problems = checkListing(draft, prices, LISTING_LIMITS.SHOPEE);
  if (draft.tierNames.length === 0) problems.push('no tiers');
  const skus = draft.variations.map((variation) => variation.sellerSku);
  if (new Set(skus).size !== skus.length) problems.push('two variations have the same seller SKU');
  for (const sku of skus.filter((s) => s.length === 0 || s.length > MAX_MODEL_SKU_LENGTH)) {
    problems.push(`seller SKU "${sku}" must be 1 to ${MAX_MODEL_SKU_LENGTH} characters`);
  }
  if (problems.length > 0) {
    throw new ShopeeError(`Listing "${draft.title}" breaks Shopee's limits: ${problems.join('; ')}`, false);
  }

  const options: string[][] = draft.tierNames.map(() => []);
  const tierIndex = draft.variations.map((variation) =>
    variation.tierValues.map((value, tier) => {
      const index = options[tier].indexOf(value);
      return index >= 0 ? index : options[tier].push(value) - 1;
    }),
  );
  return { options, tierIndex };
}
