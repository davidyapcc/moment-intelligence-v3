import { NotFoundException } from '@nestjs/common';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type { Channel } from '../generated/prisma/enums.js';
import { loadRates, WITH_PRICE_INPUTS } from '../pricing/price-changes.js';
import { defaultPriceMyr, priceOf } from '../pricing/price.js';

/** What the admin app shows of listings and their prices (ADR 0018): stored data, priced as the channels see it. */

export async function listingSummaries(db: PrismaClient, channel?: Channel) {
  const [listings, rates] = await Promise.all([
    db.listing.findMany({ where: { channel }, orderBy: { id: 'asc' }, include: WITH_PRICE_INPUTS }),
    loadRates(db),
  ]);
  return listings.map(({ id, channel: listingChannel, title, tierNames, variations, publishStatus, publishError, flaggedReason }) => {
    const prices = variations.map((variation) => new Prisma.Decimal(priceOf(variation, rates).priceMyr));
    const [min, max] = prices.length > 0 ? [Prisma.Decimal.min(...prices), Prisma.Decimal.max(...prices)] : [null, null];
    return {
      id,
      channel: listingChannel,
      title,
      tiers: tierNames.map((name, tier) => ({ name, values: [...new Set(variations.map((v) => v.tierValues[tier]!))] })),
      variationCount: variations.length,
      minPriceMyr: min?.toFixed(2) ?? null,
      maxPriceMyr: max?.toFixed(2) ?? null,
      priceRatio: min && max && !min.isZero() ? max.dividedBy(min).toFixed(2) : null,
      publishStatus,
      publishError,
      flaggedReason,
    };
  });
}

export async function listingVariations(db: PrismaClient, listingId: number) {
  const listing = await db.listing.findUnique({ where: { id: listingId }, include: WITH_PRICE_INPUTS });
  if (!listing) throw new NotFoundException(`No listing ${listingId}`);
  const rates = await loadRates(db);
  const { id, channel, title, tierNames, publishStatus, publishError, flaggedReason } = listing;
  return {
    id,
    channel,
    title,
    tierNames,
    publishStatus,
    publishError,
    flaggedReason,
    variations: listing.variations.map((variation) => ({
      id: variation.id,
      productCode: variation.providerProduct.productCode,
      tierValues: variation.tierValues,
      defaultPriceMyr: defaultPriceMyr(variation.providerProduct.netPriceUsd, rates),
      overridePriceMyr: variation.overridePriceMyr?.toFixed(2) ?? null,
      priceMyr: priceOf(variation, rates).priceMyr,
      priceSyncStatus: variation.priceSyncStatus,
      priceSyncError: variation.priceSyncError,
      pushedPriceMyr: variation.pushedPriceMyr?.toFixed(2) ?? null,
    })),
  };
}
