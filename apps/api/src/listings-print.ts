import { PrismaPg } from '@prisma/adapter-pg';
import { envSchema } from './config/env.js';
import { PrismaClient } from './generated/prisma/client.js';
import { formatChannelListings, formatFlagged } from './listings/format-listings.js';
import { flagProducts, groupListings } from './listings/group-listings.js';
import { CHANNELS, LISTING_LIMITS } from './listings/listing-limits.js';
import { loadGroupingInput } from './listings/listing-store.js';

// Prints the listings the grouping rule builds from the active products in DATABASE_URL, as Markdown for the
// README. Saves nothing. Run with the db:seed environment: pnpm listings:print.

const connectionString = envSchema.shape.DATABASE_URL.parse(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

try {
  const { products, pricing } = await loadGroupingInput(prisma);
  const groupings = CHANNELS.map((channel) => [channel, groupListings(products, LISTING_LIMITS[channel], pricing)] as const);
  const sections = groupings.map(([channel, grouping]) => formatChannelListings(channel, grouping, LISTING_LIMITS[channel]));
  const prices = `Prices are default prices: netPriceUsd × markup ${pricing.markup} × ${pricing.fxRateUsdMyr} MYR per USD, rounded to the cent.`;
  console.log([`${products.length} active provider products. ${prices}`, ...sections, formatFlagged(flagProducts(products, pricing))].join('\n\n'));
} finally {
  await prisma.$disconnect();
}
