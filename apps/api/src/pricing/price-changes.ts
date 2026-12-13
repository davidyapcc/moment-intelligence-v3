import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import type { Channel } from '../generated/prisma/enums.js';
import { MARKETPLACE_CHANNELS } from '../channels/channel-adapters.js';
import { checkListing, LISTING_LIMITS } from '../listings/listing-limits.js';
import { PUBLISH_LISTING, writeOutbox } from '../queue/outbox.js';
import { LISTING_PRICES_CHANGED } from './outbox-types.js';
import { priceOf, type Price, type PricingRates } from './price.js';

/**
 * Every write that can change a selling price (ADR 0011). Each one locks the listing rows it touches, so
 * two writers cannot together break a listing limit or queue the same listing twice.
 */

/** Why a flagged Shopee listing is neither published nor pushed (ADR 0014). */
export const HELD_REASON = "listing breaks Shopee's 7× limit";

// Only these have a ListingPublisher; the website reads prices itself (ADR 0010).
const MARKETPLACES: readonly Channel[] = MARKETPLACE_CHANNELS;

const TRANSACTION_TIMEOUT_MS = 30_000;

export interface FlaggedListing {
  listingId: number;
  title: string;
  reason: string;
}

export const WITH_PRICE_INPUTS = {
  variations: { include: { providerProduct: true }, orderBy: { id: 'asc' } },
} satisfies Prisma.ListingInclude;

type PricedListing = Prisma.ListingGetPayload<{ include: typeof WITH_PRICE_INPUTS }>;

export const loadRates = (db: Prisma.TransactionClient): Promise<PricingRates> =>
  db.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });

const pricesOf = (listing: PricedListing, rates: PricingRates): number[] =>
  listing.variations.map((v) => Number(priceOf(v, rates).priceMyr));

const problemsWith = (listing: PricedListing, prices: number[]): string[] =>
  checkListing(listing, prices, LISTING_LIMITS[listing.channel]);

/** Highest ÷ lowest, counting a zero price as one cent so that two such listings still compare. */
const spread = (prices: number[]): number => Math.max(...prices) / Math.max(Math.min(...prices), 0.01);

export async function lockListings(tx: Prisma.TransactionClient, ids: number[]): Promise<void> {
  // In id order, so two transactions cannot deadlock on each other's listings.
  await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ANY(${ids}::int[]) ORDER BY id FOR UPDATE`;
}

/**
 * Marks the variations PENDING and queues one message for each of their marketplace listings, unless one is
 * already pending. The caller holds the listings' locks.
 */
export async function queuePriceChanges(
  tx: Prisma.TransactionClient,
  changed: { id: number; listingId: number; channel: Channel }[],
): Promise<void> {
  const marketplace = changed.filter((v) => MARKETPLACES.includes(v.channel));
  if (marketplace.length === 0) return;
  await tx.variation.updateMany({ where: { id: { in: marketplace.map((v) => v.id) } }, data: { priceSyncStatus: 'PENDING', priceSyncError: null } });

  const listingIds = [...new Set(marketplace.map((v) => v.listingId))];
  // FOR UPDATE: if the relay is just taking a pending message, wait for it and then write a new one, or the
  // push it starts could read the prices from before this change and nothing would send them again.
  const pending = await tx.$queryRaw<{ listingId: number }[]>`
    SELECT (payload->>'listingId')::int AS "listingId" FROM "OutboxMessage"
    WHERE type = ${LISTING_PRICES_CHANGED} AND status = 'PENDING' AND (payload->>'listingId')::int = ANY(${listingIds}::int[])
    FOR UPDATE`;
  const queued = new Set(pending.map((m) => m.listingId));
  await tx.outboxMessage.createMany({
    data: listingIds.filter((id) => !queued.has(id)).map((listingId) => ({ type: LISTING_PRICES_CHANGED, payload: { listingId } })),
  });
}

/** Sets flaggedReason on the listings now breaking their channel's limits; an override that fixes it clears it (releaseListing). */
async function flagListings(tx: Prisma.TransactionClient, listingIds: number[]): Promise<FlaggedListing[]> {
  const rates = await loadRates(tx);
  const listings = await tx.listing.findMany({ where: { id: { in: listingIds } }, include: WITH_PRICE_INPUTS, orderBy: { id: 'asc' } });
  const flagged = listings.flatMap((listing) => {
    const problems = problemsWith(listing, pricesOf(listing, rates));
    return problems.length > 0 ? [{ listingId: listing.id, title: listing.title, reason: problems.join('; ') }] : [];
  });
  for (const { listingId, reason } of flagged) {
    await tx.listing.update({ where: { id: listingId }, data: { flaggedReason: reason } });
  }
  return flagged;
}

/**
 * After a markup, rate or cost change, already written in `tx`: queues the marketplace listings whose default
 * prices changed and flags those now past a limit. `where` narrows it to the variations whose cost changed.
 */
export async function repriceDefaults(
  tx: Prisma.TransactionClient,
  where: Prisma.VariationWhereInput = {},
): Promise<FlaggedListing[]> {
  const touched = await tx.variation.findMany({
    where: { ...where, channel: { in: [...MARKETPLACE_CHANNELS] } },
    select: { listingId: true },
    distinct: ['listingId'],
  });
  const listingIds = touched.map((v) => v.listingId);
  await lockListings(tx, listingIds);
  // Read after the lock, so an override committed meanwhile is seen.
  const changed = await tx.variation.findMany({
    where: { ...where, listingId: { in: listingIds }, overridePriceMyr: null },
    select: { id: true, listingId: true, channel: true },
  });
  await queuePriceChanges(tx, changed);
  return flagListings(tx, [...new Set(changed.map((v) => v.listingId))]);
}

/** Why the new price cannot be used, naming the listing and the prices that would pass. */
function rejection(listing: PricedListing, prices: number[], index: number): string {
  const others = prices.filter((_, i) => i !== index).map((p) => Math.round(p * 100));
  const [lowest, highest] = [Math.min(...others), Math.max(...others)];
  const ratio = LISTING_LIMITS[listing.channel].maxPriceRatio;
  const [from, to] = [Math.ceil(highest / ratio), lowest * ratio];
  const myr = (cents: number): string => (cents / 100).toFixed(2);
  const range =
    from <= to
      ? `the price must be MYR ${myr(from)} to ${myr(to)}`
      : `its other prices already run from MYR ${myr(lowest)} to ${myr(highest)}`;
  return `MYR ${prices[index]!.toFixed(2)} would put listing "${listing.title}" past ${ratio}× between its highest and lowest price: ${range}`;
}

/**
 * A held listing (ADR 0014) that an override brought back within its limits: clears the flag and queues what
 * was held. The caller holds the listing's lock.
 */
async function releaseListing(tx: Prisma.TransactionClient, listing: PricedListing): Promise<void> {
  await tx.listing.update({ where: { id: listing.id }, data: { flaggedReason: null } });
  // PENDING too: its queued job may be holding it at this moment. A second publish job is harmless.
  const isHeldPublish = listing.publishStatus === 'FAILED' && listing.publishError === HELD_REASON;
  if (isHeldPublish || listing.publishStatus === 'PENDING') {
    await tx.listing.update({ where: { id: listing.id }, data: { publishStatus: 'PENDING', publishError: null } });
    await writeOutbox(tx, PUBLISH_LISTING, [{ listingId: listing.id }]);
  }
  await queuePriceChanges(tx, listing.variations);
}

/**
 * Sets (or with null, clears) a variation's override price. Rejected when it takes the listing past its price
 * limit; on a listing already past it, a change that narrows the gap is let through so it can be repaired.
 */
export async function setOverride(prisma: PrismaClient, variationId: number, priceMyr: string | null): Promise<Price> {
  return prisma.$transaction(
    async (tx) => {
      const target = await tx.variation.findUnique({ where: { id: variationId }, select: { listingId: true } });
      if (!target) throw new NotFoundException(`No variation ${variationId}`);
      await lockListings(tx, [target.listingId]);

      const listing = await tx.listing.findUniqueOrThrow({ where: { id: target.listingId }, include: WITH_PRICE_INPUTS });
      const rates = await loadRates(tx);
      const index = listing.variations.findIndex((v) => v.id === variationId);
      const updated = await tx.variation.update({
        where: { id: variationId },
        data: { overridePriceMyr: priceMyr },
        include: { providerProduct: true },
      });

      const before = pricesOf(listing, rates);
      const price = priceOf(updated, rates);
      const after = before.with(index, Number(price.priceMyr));
      // Throwing rolls the update back. With every price zero there is no gap yet to widen.
      const wider = spread(before) > 0 && spread(after) > spread(before);
      if (problemsWith(listing, after).length > 0 && wider) {
        throw new UnprocessableEntityException(rejection(listing, after, index));
      }
      if (listing.flaggedReason && problemsWith(listing, after).length === 0) await releaseListing(tx, listing);
      else if (after[index] !== before[index]) await queuePriceChanges(tx, [updated]);
      return price;
    },
    { timeout: TRANSACTION_TIMEOUT_MS },
  );
}

export async function updatePricingConfig(
  prisma: PrismaClient,
  rates: { markup: string; fxRateUsdMyr: string },
): Promise<{ markup: string; fxRateUsdMyr: string; flaggedListings: FlaggedListing[] }> {
  return prisma.$transaction(
    async (tx) => {
      // Locked before reading, so a save still in progress cannot make this one look like no change.
      await tx.$queryRaw`SELECT id FROM "PricingConfig" WHERE id = 1 FOR UPDATE`;
      const previous = await tx.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
      const config = await tx.pricingConfig.update({ where: { id: 1 }, data: rates });
      const isUnchanged = config.markup.equals(previous.markup) && config.fxRateUsdMyr.equals(previous.fxRateUsdMyr);
      const flaggedListings = isUnchanged ? [] : await repriceDefaults(tx);
      return { markup: config.markup.toString(), fxRateUsdMyr: config.fxRateUsdMyr.toString(), flaggedListings };
    },
    { timeout: TRANSACTION_TIMEOUT_MS },
  );
}
