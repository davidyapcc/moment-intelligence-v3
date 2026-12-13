import { Prisma } from '../generated/prisma/client.js';

/** The one place a selling price is worked out (ADR 0011): decimal arithmetic, 2 places, half-up. */

// Enough digits to multiply the widest cost, markup and rate columns exactly, so rounding happens once.
const Exact = Prisma.Decimal.clone({ precision: 40 });

/** The PricingConfig fields the default price uses. */
export interface PricingRates {
  markup: Prisma.Decimal | string | number;
  fxRateUsdMyr: Prisma.Decimal | string | number;
}

export interface Price {
  /** MYR with 2 decimal places, e.g. "17.28", as the channel adapters take it. */
  priceMyr: string;
  source: 'DEFAULT' | 'OVERRIDE';
}

export const defaultPriceMyr = (netPriceUsd: Prisma.Decimal | string, { markup, fxRateUsdMyr }: PricingRates): string =>
  new Exact(netPriceUsd).times(markup).times(fxRateUsdMyr).toFixed(2, Exact.ROUND_HALF_UP);

/** A variation's selling price: its override, or else the default (ADR 0006: never stored). */
export function priceOf(
  variation: { overridePriceMyr: Prisma.Decimal | null; providerProduct: { netPriceUsd: Prisma.Decimal } },
  rates: PricingRates,
): Price {
  return variation.overridePriceMyr
    ? { priceMyr: variation.overridePriceMyr.toFixed(2), source: 'OVERRIDE' }
    : { priceMyr: defaultPriceMyr(variation.providerProduct.netPriceUsd, rates), source: 'DEFAULT' };
}
