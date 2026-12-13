import type { Channel } from '../generated/prisma/enums.js';
import type { FlaggedProduct, GroupedListing, ListingGrouping } from './group-listings.js';
import type { ListingLimits } from './listing-limits.js';

/** Markdown for the README: one table per channel, then the flagged products. */

const limit = (value: number, unit: string): string => (Number.isFinite(value) ? `${value} ${unit}` : `no ${unit} limit`);
const money = (myr: number): string => myr.toFixed(2);

const row = (listing: GroupedListing, index: number): string => {
  const values = (tier: number): string[] => [...new Set(listing.variations.map((v) => v.tierValues[tier]!))];
  const prices = listing.variations.map((v) => v.priceMyr);
  const [low, high] = [Math.min(...prices), Math.max(...prices)];
  const days = values(1).map((d) => d.replace(/ Days?$/, ''));
  return `| ${index + 1} | ${listing.title} | ${values(0).join(', ')} | ${days.join(', ')} | ${listing.variations.length} | ${money(low)}–${money(high)} | ${(high / low).toFixed(2)}× |`;
};

export function formatChannelListings(channel: Channel, { listings }: ListingGrouping, limits: ListingLimits): string {
  return [
    `### ${channel}: ${listings.length} listings`,
    '',
    `Limits: ${limit(limits.maxValuesPerTier, 'values per tier')}, ${limit(limits.maxVariations, 'variations')}, ${Number.isFinite(limits.maxPriceRatio) ? `highest ÷ lowest price ≤ ${limits.maxPriceRatio}×` : 'no price-ratio limit'}.`,
    '',
    `| # | Title | ${listings[0]?.tierNames[0] ?? 'Data'} | ${listings[0]?.tierNames[1] ?? 'Days'} | Variations | Price (MYR) | Highest ÷ lowest |`,
    '|---|---|---|---|---|---|---|',
    ...listings.map(row),
  ].join('\n');
}

export function formatFlagged(flagged: readonly FlaggedProduct[]): string {
  if (flagged.length === 0) return '### Flagged products\n\nNone.';
  return ['### Flagged products (listed on every channel; an admin should reprice)', '', ...flagged.map((f) => `- \`${f.productCode}\`: ${f.reason}`)].join('\n');
}
