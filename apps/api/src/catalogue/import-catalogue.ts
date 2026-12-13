import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrismaClient, ProviderProduct } from '../generated/prisma/client.js';
import { repriceDefaults } from '../pricing/price-changes.js';
import { normaliseCatalogue, type NormalisedCatalogue, type NormalisedProduct, type RejectedRow } from './normalise-catalogue.js';

/** The provider's full products/list response that the seed loads (570 products). */
export const CATALOGUE_FILE = join(import.meta.dirname, '../../prisma/seed/provider-products.json');

export interface ImportReport {
  created: number;
  updated: number;
  unchanged: number;
  /** Active products absent from this catalogue, now DISCONTINUED. Always 0 when any row was rejected. */
  discontinued: number;
  rejected: RejectedRow[];
}

// The full sync takes a few hundred statements; Prisma's default of 5s is too tight on a cold database.
const TRANSACTION_TIMEOUT_MS = 30_000;

const isUnchanged = (current: ProviderProduct, next: NormalisedProduct): boolean =>
  current.status === 'ACTIVE' &&
  current.name === next.name &&
  current.type === next.type &&
  current.countryGroup === next.countryGroup &&
  current.dataPerDayMb === next.dataPerDayMb &&
  current.dataTotalMb === next.dataTotalMb &&
  current.isUnlimited === next.isUnlimited &&
  current.days === next.days &&
  current.netPriceUsd.toFixed(2) === next.netPriceUsd;

/**
 * Writes a normalised catalogue in one transaction, keyed by productCode: new products are inserted,
 * changed ones (or discontinued ones that came back) updated and made ACTIVE, and unchanged rows are not
 * touched at all, so re-running the same catalogue changes nothing (lastSyncedAt = when a sync last wrote
 * the row). The catalogue is the provider's whole list, so active products missing from it are marked
 * DISCONTINUED; that step is skipped when any row was rejected, since a rejected row is absent too.
 * A changed cost queues and flags the listings that sell the product at its default price (ADR 0011).
 */
export async function writeCatalogue(
  prisma: PrismaClient,
  { products, rejected }: NormalisedCatalogue,
  now: Date = new Date(),
): Promise<ImportReport> {
  return prisma.$transaction(
    async (tx) => {
      const existing = new Map((await tx.providerProduct.findMany()).map((p) => [p.productCode, p]));
      const fresh = products.filter((p) => !existing.has(p.productCode));
      const changed = products.filter((p) => {
        const current = existing.get(p.productCode);
        return current !== undefined && !isUnchanged(current, p);
      });

      await tx.providerProduct.createMany({ data: fresh.map((p) => ({ ...p, lastSyncedAt: now })) });
      for (const product of changed) {
        await tx.providerProduct.update({
          where: { productCode: product.productCode },
          data: { ...product, status: 'ACTIVE', lastSyncedAt: now },
        });
      }
      const repriced = changed.filter((p) => existing.get(p.productCode)!.netPriceUsd.toFixed(2) !== p.netPriceUsd);
      if (repriced.length > 0) {
        await repriceDefaults(tx, { providerProduct: { productCode: { in: repriced.map((p) => p.productCode) } } });
      }
      const discontinued =
        rejected.length > 0
          ? { count: 0 }
          : await tx.providerProduct.updateMany({
              where: { status: 'ACTIVE', productCode: { notIn: products.map((p) => p.productCode) } },
              data: { status: 'DISCONTINUED', lastSyncedAt: now },
            });

      return {
        created: fresh.length,
        updated: changed.length,
        unchanged: products.length - fresh.length - changed.length,
        discontinued: discontinued.count,
        rejected,
      };
    },
    { timeout: TRANSACTION_TIMEOUT_MS },
  );
}

/** Imports a products/list response body ({ code, msg, data }) saved as JSON, e.g. CATALOGUE_FILE. */
export async function importCatalogueFile(prisma: PrismaClient, path: string = CATALOGUE_FILE): Promise<ImportReport> {
  const body: unknown = JSON.parse(await readFile(path, 'utf8'));
  const data = typeof body === 'object' && body !== null && 'data' in body ? body.data : undefined;
  return writeCatalogue(prisma, normaliseCatalogue(data));
}
