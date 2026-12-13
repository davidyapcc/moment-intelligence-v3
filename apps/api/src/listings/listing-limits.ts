import type { Channel } from '../generated/prisma/enums.js';

/** The rules a channel puts on one listing (CONTEXT.md, Listing limits). Infinity means no limit. */
export interface ListingLimits {
  maxTiers: number;
  maxValuesPerTier: number;
  maxVariations: number;
  /** Highest ÷ lowest variation price. */
  maxPriceRatio: number;
  maxTierNameLength: number;
  maxTierValueLength: number;
}

const NO_LIMIT = Number.POSITIVE_INFINITY;

/** Every channel, in the order reports list them. */
export const CHANNELS: readonly Channel[] = ['SHOPEE', 'LAZADA', 'WEBSITE'];

/** Sources in ADR 0008. Tiers are capped at 2 on the website by our choice. */
export const LISTING_LIMITS: Readonly<Record<Channel, ListingLimits>> = {
  SHOPEE: {
    maxTiers: 2,
    maxValuesPerTier: 20,
    maxVariations: 50,
    maxPriceRatio: 7,
    maxTierNameLength: NO_LIMIT,
    maxTierValueLength: NO_LIMIT,
  },
  LAZADA: {
    maxTiers: 2,
    maxValuesPerTier: 50,
    maxVariations: 60,
    maxPriceRatio: NO_LIMIT,
    maxTierNameLength: 15,
    maxTierValueLength: 20,
  },
  WEBSITE: {
    maxTiers: 2,
    maxValuesPerTier: NO_LIMIT,
    maxVariations: NO_LIMIT,
    maxPriceRatio: NO_LIMIT,
    maxTierNameLength: NO_LIMIT,
    maxTierValueLength: NO_LIMIT,
  },
};

/** The shape checkListing needs: what Listing.tierNames and Variation.tierValues hold. */
export interface ListingShape {
  tierNames: readonly string[];
  variations: readonly { tierValues: readonly string[] }[];
}

const toCents = (myr: number): number => Math.round(myr * 100);

/**
 * Every way the listing breaks the channel's limits, as messages an admin can read; empty when it passes.
 * `pricesMyr` are the variations' selling prices in any order (only highest ÷ lowest matters), so a caller
 * can check a proposed override price before saving it. Also checks the listing is a complete grid:
 * one variation for every combination of its tier values.
 */
export function checkListing(listing: ListingShape, pricesMyr: readonly number[], limits: ListingLimits): string[] {
  const { tierNames, variations } = listing;
  const problems: string[] = [];
  if (variations.length === 0) return ['listing has no variations'];
  if (tierNames.length > limits.maxTiers) problems.push(`${tierNames.length} tiers, limit ${limits.maxTiers}`);
  if (variations.some((v) => v.tierValues.length !== tierNames.length)) {
    return [...problems, 'a variation does not have one value per tier'];
  }

  tierNames.forEach((name, tier) => {
    if (name.length > limits.maxTierNameLength) problems.push(`tier name "${name}" longer than ${limits.maxTierNameLength}`);
    const values = new Set(variations.map((v) => v.tierValues[tier]!));
    if (values.size > limits.maxValuesPerTier) problems.push(`${values.size} ${name} values, limit ${limits.maxValuesPerTier}`);
    for (const value of values) {
      if (value.length > limits.maxTierValueLength) problems.push(`${name} value "${value}" longer than ${limits.maxTierValueLength}`);
    }
  });

  if (variations.length > limits.maxVariations) problems.push(`${variations.length} variations, limit ${limits.maxVariations}`);
  const gridSize = tierNames.reduce((size, _, tier) => size * new Set(variations.map((v) => v.tierValues[tier])).size, 1);
  const combinations = new Set(variations.map((v) => JSON.stringify(v.tierValues))).size;
  if (combinations !== variations.length) problems.push('two variations share the same tier values');
  else if (combinations !== gridSize) problems.push(`incomplete grid: ${combinations} of ${gridSize} combinations`);

  if (pricesMyr.length > 0 && Number.isFinite(limits.maxPriceRatio)) {
    // Whole cents, so a price exactly at the limit is not rejected by float error.
    const cents = pricesMyr.map(toCents);
    const [lowest, highest] = [Math.min(...cents), Math.max(...cents)];
    // Every comparison with NaN is false, so a bad price would otherwise pass.
    if (cents.some(Number.isNaN)) problems.push('a price is not a number');
    else if (highest > lowest * limits.maxPriceRatio) {
      problems.push(`highest price ${highest / 100} is more than ${limits.maxPriceRatio}× the lowest ${lowest / 100}`);
    }
  }
  return problems;
}
