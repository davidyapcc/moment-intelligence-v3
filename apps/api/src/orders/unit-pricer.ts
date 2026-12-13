import { Injectable } from '@nestjs/common';
import { defaultPriceMyr } from '../listings/group-listings.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Injection token for the website's unit price (ADR 0011). */
export const UNIT_PRICER = Symbol('UNIT_PRICER');

export interface UnitPricer {
  priceFor(variationId: number): Promise<{ priceMyr: string; source: 'DEFAULT' | 'OVERRIDE' }>;
}

/**
 * shortcut: stands in until DAV-9 merges; then bind UNIT_PRICER to its PricingService and delete
 * this class (defaultPriceMyr can be a cent off ADR 0011's rounding).
 */
@Injectable()
export class TemporaryUnitPricer implements UnitPricer {
  constructor(private readonly prisma: PrismaService) {}

  async priceFor(variationId: number): ReturnType<UnitPricer['priceFor']> {
    const [variation, config] = await Promise.all([
      this.prisma.variation.findUniqueOrThrow({ where: { id: variationId }, include: { providerProduct: true } }),
      this.prisma.pricingConfig.findUniqueOrThrow({ where: { id: 1 } }),
    ]);
    if (variation.overridePriceMyr) return { priceMyr: variation.overridePriceMyr.toFixed(2), source: 'OVERRIDE' };
    const pricing = { markup: config.markup.toNumber(), fxRateUsdMyr: config.fxRateUsdMyr.toNumber() };
    return { priceMyr: defaultPriceMyr(variation.providerProduct.netPriceUsd.toString(), pricing).toFixed(2), source: 'DEFAULT' };
  }
}
