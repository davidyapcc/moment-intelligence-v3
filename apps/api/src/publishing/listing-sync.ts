import { Inject, Injectable } from '@nestjs/common';
import { CHANNEL_REGISTRY, type ChannelRegistry, type ListingDraft } from '../channels/channel-adapters.js';
import { LazadaError } from '../channels/lazada/lazada-client.js';
import { ShopeeError } from '../channels/shopee/shopee-client.js';
import type { Prisma } from '../generated/prisma/client.js';
import { HELD_REASON, loadRates, lockListings, WITH_PRICE_INPUTS } from '../pricing/price-changes.js';
import { priceOf } from '../pricing/price.js';
import { PrismaService } from '../prisma/prisma.service.js';

type SyncedListing = Prisma.ListingGetPayload<{ include: typeof WITH_PRICE_INPUTS }>;

const WRITE_TIMEOUT_MS = 30_000;

interface SentPrice {
  variationId: number;
  priceMyr: string;
  /** Set by a publish. */
  externalSkuId?: string;
}

/** A platform error says whether a retry can help; anything else (database, network) is retried. */
export function isRetryable(error: unknown): boolean {
  // A half-made Shopee item is permanent only without its id, and the publish stores that first.
  if (error instanceof ShopeeError) return error.retryable || error.externalItemId !== undefined;
  return error instanceof LazadaError ? error.retryable : true;
}

const isHeld = (listing: SyncedListing): boolean => listing.channel === 'SHOPEE' && listing.flaggedReason !== null;

const describe = (listing: SyncedListing): string => `${listing.title}. Travel eSIM delivered digitally as a QR code.`;

/**
 * The work behind a listing's queue jobs (ADR 0014). Both read the listing as it is now, and are safe to run
 * twice.
 */
@Injectable()
export class ListingSync {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CHANNEL_REGISTRY) private readonly channels: ChannelRegistry,
  ) {}

  /** Creates the item (or finishes the one already linked) with current prices and stores the platform's ids. */
  async publish(listingId: number): Promise<void> {
    const listing = await this.load(listingId);
    const publisher = listing && this.channels[listing.channel]?.listings;
    // Only a queued listing: a repeated job for a PUBLISHED or FAILED one must not create it again.
    if (!publisher || listing.publishStatus !== 'PENDING') return;
    if (isHeld(listing)) {
      // Only while still flagged: an override releasing it right now queues its own publish.
      await this.prisma.listing.updateMany({
        where: { id: listingId, flaggedReason: { not: null } },
        data: { publishStatus: 'FAILED', publishError: HELD_REASON },
      });
      return this.hold(listingId);
    }

    const rates = await loadRates(this.prisma);
    const variations = listing.variations.map((v) => ({ variation: v, ...priceOf(v, rates) }));
    const draft: ListingDraft = {
      externalItemId: listing.externalItemId,
      title: listing.title,
      description: describe(listing),
      tierNames: listing.tierNames,
      variations: variations.map(({ variation, priceMyr }) => ({
        sellerSku: variation.providerProduct.productCode,
        externalSkuId: variation.externalSkuId,
        tierValues: variation.tierValues,
        priceMyr,
      })),
    };

    // shortcut: a crash, or a failed write of the id, right after the platform created the item makes the retry
    // create it again; search the shop for the seller SKUs before creating if that happens in practice.
    const published = await publisher.publish(draft).catch(async (error: unknown) => {
      if (error instanceof ShopeeError && error.externalItemId) {
        await this.prisma.listing.update({ where: { id: listingId }, data: { externalItemId: error.externalItemId } });
      }
      throw error;
    });

    // The item id first, on its own: should the fuller write below fail, the retry updates this item.
    await this.prisma.listing.update({ where: { id: listingId }, data: { externalItemId: published.externalItemId } });
    const skuIds = new Map(published.skus.map((sku) => [sku.sellerSku, sku.externalSkuId]));
    await this.record(
      listingId,
      variations.map(({ variation, priceMyr }) => ({
        variationId: variation.id,
        priceMyr,
        externalSkuId: skuIds.get(variation.providerProduct.productCode),
      })),
      { publishStatus: 'PUBLISHED', publishError: null },
    );
  }

  /** Sends the prices that differ from what the channel last confirmed; nothing before the listing is published. */
  async pushPrices(listingId: number): Promise<void> {
    const listing = await this.load(listingId);
    const publisher = listing && this.channels[listing.channel]?.listings;
    if (!publisher || listing.publishStatus !== 'PUBLISHED') return;
    if (isHeld(listing)) return this.hold(listingId);

    const rates = await loadRates(this.prisma);
    const variations = listing.variations.map((v) => ({ variation: v, ...priceOf(v, rates) }));
    const changed = variations.filter(({ variation, priceMyr }) => variation.pushedPriceMyr?.toFixed(2) !== priceMyr);
    if (changed.length > 0) {
      // Unknown until confirmed: a push may apply in part, and the old value must not let a retry skip it.
      await this.prisma.variation.updateMany({
        where: { id: { in: changed.map(({ variation }) => variation.id) } },
        data: { pushedPriceMyr: null, priceSyncStatus: 'PENDING' },
      });
      await publisher.updatePrices(
        listing.externalItemId!,
        changed.map(({ variation, priceMyr }) => ({
          externalSkuId: variation.externalSkuId!,
          sellerSku: variation.providerProduct.productCode,
          priceMyr,
        })),
      );
    }
    await this.record(listingId, variations.map(({ variation, priceMyr }) => ({ variationId: variation.id, priceMyr })));
  }

  /** Keeps a failed job's error on the rows; on the last attempt they become FAILED. */
  async recordFailure(job: 'publish' | 'push', listingId: number, message: string, isFinal: boolean): Promise<void> {
    if (job === 'publish') {
      await this.prisma.listing.updateMany({
        where: { id: listingId, publishStatus: 'PENDING' },
        data: { publishError: message, ...(isFinal && { publishStatus: 'FAILED' }) },
      });
      return;
    }
    await this.prisma.variation.updateMany({
      where: { listingId, priceSyncStatus: { not: 'SYNCED' } },
      data: { priceSyncError: message, ...(isFinal && { priceSyncStatus: 'FAILED' }) },
    });
  }

  private load(listingId: number): Promise<SyncedListing | null> {
    return this.prisma.listing.findUnique({ where: { id: listingId }, include: WITH_PRICE_INPUTS });
  }

  private async hold(listingId: number): Promise<void> {
    await this.prisma.variation.updateMany({ where: { listingId }, data: { priceSyncStatus: 'FAILED', priceSyncError: HELD_REASON } });
  }

  /**
   * Writes what the channel confirmed. A price that changed while it was being sent stays PENDING: the message
   * that change queued runs next. The listing lock keeps pricing from changing one in between.
   */
  private async record(listingId: number, sent: SentPrice[], published?: Prisma.ListingUpdateInput): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockListings(tx, [listingId]);
      if (published) await tx.listing.update({ where: { id: listingId }, data: published });
      const listing = await tx.listing.findUniqueOrThrow({ where: { id: listingId }, include: WITH_PRICE_INPUTS });
      const rates = await loadRates(tx);
      const current = new Map(listing.variations.map((v) => [v.id, priceOf(v, rates).priceMyr]));
      for (const { variationId, priceMyr, externalSkuId } of sent) {
        await tx.variation.update({
          where: { id: variationId },
          data: {
            externalSkuId,
            pushedPriceMyr: priceMyr,
            priceSyncStatus: current.get(variationId) === priceMyr ? 'SYNCED' : 'PENDING',
            priceSyncError: null,
          },
        });
      }
      // Long: after a publish, losing this write would create the item again on retry.
    }, { timeout: WRITE_TIMEOUT_MS });
  }
}
