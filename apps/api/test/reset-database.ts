import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { useTestDatabase } from './test-env.js';

// Runs before each DB test file: every file starts from empty tables.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: useTestDatabase() }) });
try {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length > 0) {
    const names = tables.map(({ tablename }) => `"public"."${tablename}"`).join(', ');
    await prisma.$executeRawUnsafe(`TRUNCATE ${names} RESTART IDENTITY CASCADE`);
    // The migration inserts this row and the TRUNCATE just removed it; put back the same values.
    await prisma.pricingConfig.create({ data: { markup: '1.5', fxRateUsdMyr: '4' } });
  }
} finally {
  await prisma.$disconnect();
}
