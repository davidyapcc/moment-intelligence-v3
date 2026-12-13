import type { ListingDraft } from '../channel-adapters.js';
import { ShopeeError } from './shopee-client.js';

// Shopee MY listing limits (ADR 0008; docs/research/shopee-open-platform.md, Limits).
const MAX_TIERS = 2;
const MAX_OPTIONS_PER_TIER = 20;
/** Shopee counts the full grid of options, not only the models sent. */
const MAX_MODELS = 50;
const MAX_PRICE_RATIO = 7;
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
 * breaks, so a listing Shopee would refuse never reaches the API.
 */
export function shopeeTiers(draft: ListingDraft): ShopeeTiers {
  const problems: string[] = [];
  const tierCount = draft.tierNames.length;
  if (tierCount < 1 || tierCount > MAX_TIERS) problems.push(`needs 1 to ${MAX_TIERS} tiers, has ${tierCount}`);
  if (draft.variations.length === 0) problems.push('has no variations');

  const options: string[][] = draft.tierNames.map(() => []);
  const tierIndex = draft.variations.map((variation) => {
    if (variation.tierValues.length !== tierCount) {
      problems.push(`${variation.sellerSku} has ${variation.tierValues.length} tier values for ${tierCount} tiers`);
    }
    return variation.tierValues.slice(0, tierCount).map((value, tier) => {
      const index = options[tier].indexOf(value);
      return index >= 0 ? index : options[tier].push(value) - 1;
    });
  });

  options.forEach((values, tier) => {
    if (values.length > MAX_OPTIONS_PER_TIER) {
      problems.push(`tier "${draft.tierNames[tier]}" has ${values.length} options (max ${MAX_OPTIONS_PER_TIER})`);
    }
  });
  const gridSize = options.reduce((size, values) => size * values.length, 1);
  if (gridSize > MAX_MODELS) problems.push(`its tiers make ${gridSize} combinations (max ${MAX_MODELS})`);
  if (new Set(tierIndex.map((index) => index.join(','))).size !== tierIndex.length) {
    problems.push('two variations have the same tier values');
  }

  const skus = draft.variations.map((variation) => variation.sellerSku);
  if (new Set(skus).size !== skus.length) problems.push('two variations have the same seller SKU');
  for (const sku of skus.filter((s) => s.length === 0 || s.length > MAX_MODEL_SKU_LENGTH)) {
    problems.push(`seller SKU "${sku}" must be 1 to ${MAX_MODEL_SKU_LENGTH} characters`);
  }

  const prices = draft.variations.map((variation) => Number(variation.priceMyr));
  if (prices.some((price) => !(price > 0))) problems.push('every price must be above 0');
  else if (prices.length > 0 && Math.max(...prices) > MAX_PRICE_RATIO * Math.min(...prices)) {
    problems.push(`highest price ${Math.max(...prices)} is over ${MAX_PRICE_RATIO}x the lowest ${Math.min(...prices)}`);
  }

  if (problems.length > 0) {
    throw new ShopeeError(`Listing "${draft.title}" breaks Shopee's limits: ${problems.join('; ')}`, false);
  }
  return { options, tierIndex };
}
