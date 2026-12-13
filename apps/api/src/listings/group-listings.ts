import type { ProviderProductType } from '../generated/prisma/enums.js';
import { checkListing, type ListingLimits } from './listing-limits.js';

/**
 * The grouping rule of ADR 0008: products are split into grids (destination × type, with top-tier day
 * passes apart), and each grid is cut by straight cuts into the fewest complete blocks that pass the
 * channel's listing limits. Pure and deterministic: no DB access, and input order does not matter.
 */

/** The ProviderProduct fields the rule reads; NormalisedProduct and a ProviderProduct row (with a string price) both fit. */
export interface GroupableProduct {
  productCode: string;
  type: ProviderProductType;
  countryGroup: string;
  dataPerDayMb: number | null;
  dataTotalMb: number | null;
  isUnlimited: boolean;
  days: number;
  netPriceUsd: string;
}

/** PricingConfig as numbers: default price = netPriceUsd × markup × fxRateUsdMyr. */
export interface Pricing {
  markup: number;
  fxRateUsdMyr: number;
}

export interface GroupedVariation {
  productCode: string;
  /** [data value, days value], e.g. ["3GB/Day", "7 Days"]. */
  tierValues: string[];
  /** Default price, rounded as sold. */
  priceMyr: number;
}

export interface GroupedListing {
  title: string;
  tierNames: string[];
  variations: GroupedVariation[];
}

export interface FlaggedProduct {
  productCode: string;
  reason: string;
}

export interface ListingGrouping {
  listings: GroupedListing[];
}

export const TIER_NAMES = ['Data', 'Days'] as const;

const MB_PER_GB = 1024;
const DESTINATIONS: Readonly<Record<string, string>> = {
  CN: 'China',
  'HK|MO': 'Hong Kong & Macau',
  SG: 'Singapore',
  TH: 'Thailand',
  VN: 'Vietnam',
};
const TYPE_NAMES: Readonly<Record<ProviderProductType, string>> = { DAY_PASS: 'Day Pass', DATA_PLAN: 'Data Plan' };

// shortcut: a minimal copy of the default price formula for the 7× check, in floating point: exact only while markup × rate
// is a whole number (the seeded 1.5 × 4), otherwise a cent off ADR 0011's half-up rounding at times. Do not reuse it for
// stored or pushed prices; DAV-9 owns pricing, switch to its function then.
export const defaultPriceMyr = (netPriceUsd: string, { markup, fxRateUsdMyr }: Pricing): number =>
  Math.round(Math.round(Number(netPriceUsd) * 100) * markup * fxRateUsdMyr) / 100;

/** Data amount used to order a grid's rows; Unlimited sorts above every capped amount. */
const dataKey = (p: GroupableProduct): number => (p.isUnlimited ? Number.POSITIVE_INFINITY : (p.dataPerDayMb ?? p.dataTotalMb ?? 0));
const amountLabel = (mb: number): string => (mb % MB_PER_GB === 0 ? `${mb / MB_PER_GB}GB` : `${mb}MB`);
const dataLabel = (p: GroupableProduct): string =>
  p.isUnlimited ? 'Unlimited' : p.type === 'DAY_PASS' ? `${amountLabel(p.dataPerDayMb ?? 0)}/Day` : amountLabel(p.dataTotalMb ?? 0);
const daysLabel = (days: number): string => (days === 1 ? '1 Day' : `${days} Days`);
const destinationOf = (countryGroup: string): string => DESTINATIONS[countryGroup] ?? countryGroup.split('|').join(' & ');

interface Grid {
  countryGroup: string;
  type: ProviderProductType;
  isTopTier: boolean;
  /** Data keys and day counts, ascending: neighbours in these lists are neighbouring values. */
  rows: number[];
  cols: number[];
  /** cells[row][col], undefined where the provider has no product. */
  cells: (GroupableProduct | undefined)[][];
}

/** Rows [r0, r1) × columns [c0, c1) of a grid. */
interface Block {
  r0: number;
  r1: number;
  c0: number;
  c1: number;
}

/** A partition of a block into listings; minSize is the smallest listing's variation count. */
interface Plan {
  count: number;
  minSize: number;
  blocks: Block[];
}

const ascending = (a: number, b: number): number => a - b;

function buildGrids(products: readonly GroupableProduct[]): Grid[] {
  // Top tier = the highest daily allowance of a destination's day passes (Unlimited, or 100GB/Day for HK & MO).
  const topDayPass = new Map<string, number>();
  for (const p of products) {
    if (p.type === 'DAY_PASS') topDayPass.set(p.countryGroup, Math.max(topDayPass.get(p.countryGroup) ?? 0, dataKey(p)));
  }
  const groups = new Map<string, { countryGroup: string; type: ProviderProductType; isTopTier: boolean; products: GroupableProduct[] }>();
  for (const p of products) {
    const isTopTier = p.type === 'DAY_PASS' && dataKey(p) === topDayPass.get(p.countryGroup);
    const key = JSON.stringify([p.countryGroup, p.type, isTopTier]);
    const group = groups.get(key) ?? { countryGroup: p.countryGroup, type: p.type, isTopTier, products: [] };
    groups.set(key, { ...group, products: [...group.products, p] });
  }

  return [...groups.values()]
    .map(({ products: members, ...id }): Grid => {
      const rows = [...new Set(members.map(dataKey))].toSorted(ascending);
      const cols = [...new Set(members.map((p) => p.days))].toSorted(ascending);
      const cells: (GroupableProduct | undefined)[][] = rows.map(() => cols.map(() => undefined));
      for (const p of members) {
        const [r, c] = [rows.indexOf(dataKey(p)), cols.indexOf(p.days)];
        if (cells[r]![c]) throw new Error(`${p.productCode} and ${cells[r]![c]!.productCode} have the same data and days`);
        cells[r]![c] = p;
      }
      return { ...id, rows, cols, cells };
    })
    .toSorted(
      (a, b) =>
        a.countryGroup.localeCompare(b.countryGroup) || a.type.localeCompare(b.type) || Number(a.isTopTier) - Number(b.isTopTier),
    );
}

const productsIn = (grid: Grid, { r0, r1, c0, c1 }: Block): (GroupableProduct | undefined)[] =>
  grid.cells.slice(r0, r1).flatMap((row) => row.slice(c0, c1));

const toListing = (grid: Grid, block: Block, pricing: Pricing): GroupedListing => {
  const products = productsIn(grid, block).filter((p) => p !== undefined);
  const range = (labels: string[]): string => {
    const [first, last] = [labels[0]!, labels.at(-1)!];
    if (first === last) return first;
    const [a, b] = [first.match(/^(\d+)(.*)$/), last.match(/^(\d+)(.*)$/)];
    return a && b && a[2] === b[2] ? `${a[1]}-${b[1]}${a[2]}` : `${first}-${last}`;
  };
  const dataRange = range(grid.cells.slice(block.r0, block.r1).map((row) => dataLabel(row.find((p) => p !== undefined)!)));
  const days = grid.cols.slice(block.c0, block.c1);
  const dayRange = days.length === 1 ? daysLabel(days[0]!) : `${days[0]}-${days.at(-1)} Days`;
  return {
    title: `${destinationOf(grid.countryGroup)} eSIM ${TYPE_NAMES[grid.type]} ${dataRange}, ${dayRange}`,
    tierNames: [...TIER_NAMES],
    variations: products.map((p) => ({
      productCode: p.productCode,
      tierValues: [dataLabel(p), daysLabel(p.days)],
      priceMyr: defaultPriceMyr(p.netPriceUsd, pricing),
    })),
  };
};

const isBetter = (candidate: Plan, best: Plan | null): boolean =>
  !best || candidate.count < best.count || (candidate.count === best.count && candidate.minSize > best.minSize);
const join = (a: Plan, b: Plan): Plan => ({
  count: a.count + b.count,
  minSize: Math.min(a.minSize, b.minSize),
  blocks: [...a.blocks, ...b.blocks],
});

/**
 * Guillotine DP over every sub-block. For each block it keeps the best plan overall and the best that cuts
 * along Days only, each ranked by fewest listings, then largest smallest listing; the first cut found wins
 * a full tie, and Days cuts are tried before Data cuts, each from the lowest position up.
 */
function cutGrid(grid: Grid, fits: (block: Block) => boolean): Block[] {
  const memo = new Map<string, { any: Plan | null; daysOnly: Plan | null }>();

  const solve = (block: Block): { any: Plan | null; daysOnly: Plan | null } => {
    const key = `${block.r0},${block.r1},${block.c0},${block.c1}`;
    const known = memo.get(key);
    if (known) return known;

    const cells = productsIn(grid, block);
    const present = cells.filter((p) => p !== undefined).length;
    let result: { any: Plan | null; daysOnly: Plan | null };
    if (present === 0) {
      const empty: Plan = { count: 0, minSize: Number.POSITIVE_INFINITY, blocks: [] };
      result = { any: empty, daysOnly: empty };
    } else if (present === cells.length && fits(block)) {
      // One listing is the fewest possible; any cut would only make a smaller listing.
      const whole: Plan = { count: 1, minSize: present, blocks: [block] };
      result = { any: whole, daysOnly: whole };
    } else {
      let [any, daysOnly]: (Plan | null)[] = [null, null];
      for (let c = block.c0 + 1; c < block.c1; c++) {
        const [left, right] = [solve({ ...block, c1: c }), solve({ ...block, c0: c })];
        const both = left.any && right.any ? join(left.any, right.any) : null;
        if (both && isBetter(both, any)) any = both;
        const daysCut = left.daysOnly && right.daysOnly ? join(left.daysOnly, right.daysOnly) : null;
        if (daysCut && isBetter(daysCut, daysOnly)) daysOnly = daysCut;
      }
      for (let r = block.r0 + 1; r < block.r1; r++) {
        const [top, bottom] = [solve({ ...block, r1: r }), solve({ ...block, r0: r })];
        const both = top.any && bottom.any ? join(top.any, bottom.any) : null;
        if (both && isBetter(both, any)) any = both;
      }
      result = { any, daysOnly };
    }
    memo.set(key, result);
    return result;
  };

  const { any, daysOnly } = solve({ r0: 0, r1: grid.rows.length, c0: 0, c1: grid.cols.length });
  if (!any) throw new Error(`${grid.countryGroup} ${grid.type}: a single product breaks the listing limits`);
  return (daysOnly && daysOnly.count === any.count ? daysOnly : any).blocks;
}

/**
 * Products a longer plan with the same data beats on price (e.g. China 1GB data plan, 5 days, costs more than 7 days).
 * They are listed like the rest but worth an admin's look. Channel limits play no part, so this runs once, not per channel.
 */
export function flagProducts(products: readonly GroupableProduct[], pricing: Pricing): FlaggedProduct[] {
  const price = (p: GroupableProduct): number => defaultPriceMyr(p.netPriceUsd, pricing);
  return products
    .flatMap((p) => {
      const longer = products.filter(
        (o) => o.countryGroup === p.countryGroup && o.type === p.type && dataKey(o) === dataKey(p) && o.days > p.days && price(o) < price(p),
      );
      if (longer.length === 0) return [];
      const cheapest = longer.toSorted((a, b) => price(a) - price(b) || a.days - b.days)[0]!;
      const what = `${destinationOf(p.countryGroup)} ${TYPE_NAMES[p.type]} ${dataLabel(p)}, ${daysLabel(p.days)}`;
      const reason = `${what} costs MYR ${price(p).toFixed(2)}, more than ${daysLabel(cheapest.days)} at MYR ${price(cheapest).toFixed(2)}`;
      return [{ productCode: p.productCode, reason }];
    })
    .toSorted((a, b) => a.productCode.localeCompare(b.productCode));
}

/** Groups products into one channel's listings (ADR 0008). Every product is in exactly one variation. */
export function groupListings(products: readonly GroupableProduct[], limits: ListingLimits, pricing: Pricing): ListingGrouping {
  const listings = buildGrids(products).flatMap((grid) => {
    const fits = (block: Block): boolean => {
      const listing = toListing(grid, block, pricing);
      return checkListing(listing, listing.variations.map((v) => v.priceMyr), limits).length === 0;
    };
    return cutGrid(grid, fits).map((block) => toListing(grid, block, pricing));
  });
  return { listings };
}
