import type { PrismaClient } from '../generated/prisma/client.js';

/** Removes every row, for a test database only: the DB tests and the admin's smoke test start from this. */
export async function emptyDatabase(prisma: PrismaClient): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const names = tables.map(({ tablename }) => `"public"."${tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${names} RESTART IDENTITY CASCADE`);
  // The migration inserts this row and the TRUNCATE just removed it; put back the same values.
  await prisma.pricingConfig.create({ data: { markup: '1.5', fxRateUsdMyr: '4' } });
}
