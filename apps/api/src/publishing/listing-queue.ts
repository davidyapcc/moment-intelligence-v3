import { ConflictException, NotFoundException } from '@nestjs/common';
import type { MarketplaceChannel } from '../channels/channel-adapters.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { lockListings, queuePriceChanges } from '../pricing/price-changes.js';
import { PUBLISH_LISTING, writeOutbox } from '../queue/outbox.js';

/** The ways a listing gets onto its channel's queue, each through the outbox (ADR 0003, 0014). */

export const MARKETPLACE_CHANNELS = ['SHOPEE', 'LAZADA'] as const satisfies readonly MarketplaceChannel[];

/**
 * Queues a publish for every listing of these channels that was never queued, and returns how many. A FAILED
 * one is left to publishListing: its item may half exist, and a second create would duplicate it.
 */
export function queueUnpublished(prisma: PrismaClient, channels: readonly MarketplaceChannel[] = MARKETPLACE_CHANNELS): Promise<number> {
  return prisma.$transaction(async (tx) => {
    // One statement claims the rows, so two runs at once cannot queue a listing twice.
    const claimed = await tx.listing.updateManyAndReturn({
      where: { channel: { in: [...channels] }, externalItemId: null, publishStatus: 'UNPUBLISHED' },
      data: { publishStatus: 'PENDING' },
      select: { id: true },
    });
    await writeOutbox(tx, PUBLISH_LISTING, claimed.map(({ id }) => ({ listingId: id })));
    return claimed.length;
  });
}

/** The locked marketplace listing; 404 if unknown, 409 on the website. */
async function lockMarketplaceListing(tx: Prisma.TransactionClient, listingId: number) {
  await lockListings(tx, [listingId]);
  const listing = await tx.listing.findUnique({ where: { id: listingId }, include: { variations: true } });
  if (!listing) throw new NotFoundException(`No listing ${listingId}`);
  if (listing.channel === 'WEBSITE') throw new ConflictException('Website listings are not published anywhere');
  return listing;
}

/** Queues one listing again; with externalItemId, it is first linked to that existing item, so none is created. */
export async function publishListing(prisma: PrismaClient, listingId: number, externalItemId?: string): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      const listing = await lockMarketplaceListing(tx, listingId);
      if (listing.publishStatus === 'PUBLISHED') throw new ConflictException(`Listing ${listingId} is already published`);
      await tx.listing.update({ where: { id: listingId }, data: { publishStatus: 'PENDING', publishError: null, externalItemId } });
      await writeOutbox(tx, PUBLISH_LISTING, [{ listingId }]);
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException(`Item ${externalItemId} is already linked to another listing`);
    }
    throw error;
  }
}

/** Queues a published listing's prices again, e.g. after a push ended FAILED. */
export async function pushListingPrices(prisma: PrismaClient, listingId: number): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const listing = await lockMarketplaceListing(tx, listingId);
    if (listing.publishStatus !== 'PUBLISHED') throw new ConflictException(`Listing ${listingId} is not published yet`);
    await queuePriceChanges(tx, listing.variations);
  });
}
