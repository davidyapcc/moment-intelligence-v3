/** Injection token for the website's unit price (ADR 0011), bound to PricingService. */
export const UNIT_PRICER = Symbol('UNIT_PRICER');

export interface UnitPricer {
  priceFor(variationId: number): Promise<{ priceMyr: string; source: 'DEFAULT' | 'OVERRIDE' }>;
}
