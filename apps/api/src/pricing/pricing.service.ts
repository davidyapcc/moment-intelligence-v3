import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { loadRates, WITH_PRICE_INPUTS } from './price-changes.js';
import { priceOf, type Price } from './price.js';

/** What a variation sells for right now: orders snapshot it, publishing sends it. */
@Injectable()
export class PricingService {
  constructor(private readonly prisma: PrismaService) {}

  async priceFor(variationId: number): Promise<Price> {
    const variation = await this.prisma.variation.findUnique({ where: { id: variationId }, include: { providerProduct: true } });
    if (!variation) throw new NotFoundException(`No variation ${variationId}`);
    return priceOf(variation, await loadRates(this.prisma));
  }

  async pricesForListing(listingId: number): Promise<(Price & { variationId: number })[]> {
    const listing = await this.prisma.listing.findUnique({ where: { id: listingId }, include: WITH_PRICE_INPUTS });
    if (!listing) throw new NotFoundException(`No listing ${listingId}`);
    const rates = await loadRates(this.prisma);
    return listing.variations.map((v) => ({ variationId: v.id, ...priceOf(v, rates) }));
  }
}
