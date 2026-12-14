import { NotFoundException } from '@nestjs/common';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type { Channel } from '../generated/prisma/enums.js';
import { loadRates, WITH_PRICE_INPUTS } from '../pricing/price-changes.js';
import { defaultPriceMyr, priceOf } from '../pricing/price.js';

/** Listings and their prices as the admin app (ADR 0018) and the website's shop page show them: stored data, priced as the channels see it. */

const tiersOf = (tierNames: string[], variations: { tierValues: string[] }[]) =>
  tierNames.map((name, tier) => ({ name, values: [...new Set(variations.map((v) => v.tierValues[tier]!))] }));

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
      tiers: tiersOf(tierNames, variations),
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

/** Public, so only what a buyer may see: no costs, overrides, flags or publish state. */
export async function websiteListings(db: PrismaClient) {
  const onSale = { providerProduct: { status: 'ACTIVE' } } satisfies Prisma.VariationWhereInput;
  const [listings, rates] = await Promise.all([
    db.listing.findMany({
      where: { channel: 'WEBSITE', variations: { some: onSale } },
      orderBy: { id: 'asc' },
      include: { variations: { ...WITH_PRICE_INPUTS.variations, where: onSale } },
    }),
    loadRates(db),
  ]);
  return listings.map(({ id, title, tierNames, variations }) => ({
    id,
    title,
    tiers: tiersOf(tierNames, variations),
    variations: variations.map((variation) => ({
      id: variation.id,
      tierValues: variation.tierValues,
      priceMyr: priceOf(variation, rates).priceMyr,
    })),
  }));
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
