import type { PrismaClient, ProviderProduct } from '../generated/prisma/client.js';
import type { Channel } from '../generated/prisma/enums.js';
import { groupListings, type GroupableProduct, type Pricing } from './group-listings.js';
import { LISTING_LIMITS } from './listing-limits.js';

export interface GroupingInput {
  products: (GroupableProduct & { id: number })[];
  pricing: Pricing;
}

export type GenerateReport = { channel: Channel; listings: number; variations: number } | { channel: Channel; skipped: string };

// One channel's listings are a few dozen inserts; Prisma's default of 5s is tight on a cold database.
const TRANSACTION_TIMEOUT_MS = 30_000;

const toGroupable = (p: ProviderProduct): GroupableProduct & { id: number } => ({ ...p, netPriceUsd: p.netPriceUsd.toFixed(2) });

/** Active provider products and the pricing config, as groupListings takes them. */
export async function loadGroupingInput(prisma: PrismaClient): Promise<GroupingInput> {
  const [products, config] = await Promise.all([
    prisma.providerProduct.findMany({ where: { status: 'ACTIVE' }, orderBy: { productCode: 'asc' } }),
    prisma.pricingConfig.findUnique({ where: { id: 1 } }),
  ]);
  if (!config) throw new Error('PricingConfig row 1 is missing; run the migrations');
  return {
    products: products.map(toGroupable),
    pricing: { markup: config.markup.toNumber(), fxRateUsdMyr: config.fxRateUsdMyr.toNumber() },
  };
}

/**
 * Saves a channel's listings and variations, only when the channel has none: listings are set up once and
 * never regrouped (ADR 0006, 0008). Platform ids stay null until published (DAV-12). Two runs at once cannot
 * list a product twice: the second fails on Variation's (channel, providerProductId) unique.
 */
export async function generateListings(prisma: PrismaClient, channel: Channel): Promise<GenerateReport> {
  const { products, pricing } = await loadGroupingInput(prisma);
  if (products.length === 0) return { channel, skipped: 'no active provider products; import the catalogue first' };
  const { listings } = groupListings(products, LISTING_LIMITS[channel], pricing);
  const productIds = new Map(products.map((p) => [p.productCode, p.id]));

  return prisma.$transaction(
    async (tx) => {
      const existing = await tx.listing.count({ where: { channel } });
      if (existing > 0) return { channel, skipped: `${existing} listings already exist` };
      for (const listing of listings) {
        await tx.listing.create({
          data: {
            channel,
            title: listing.title,
            tierNames: listing.tierNames,
            variations: {
              create: listing.variations.map((v) => ({ providerProductId: productIds.get(v.productCode)!, tierValues: v.tierValues })),
            },
          },
        });
      }
      return { channel, listings: listings.length, variations: listings.reduce((n, l) => n + l.variations.length, 0) };
    },
    { timeout: TRANSACTION_TIMEOUT_MS },
  );
}

/** Active provider products with no variation on the channel, e.g. ones the provider added after setup. */
export function findUnlistedProducts(prisma: PrismaClient, channel: Channel): Promise<ProviderProduct[]> {
  return prisma.providerProduct.findMany({
    where: { status: 'ACTIVE', variations: { none: { channel } } },
    orderBy: { productCode: 'asc' },
  });
}
