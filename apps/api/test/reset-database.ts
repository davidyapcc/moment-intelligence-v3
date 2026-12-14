import { PrismaPg } from '@prisma/adapter-pg';
import { emptyDatabase } from '../src/demo/empty-database.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { useTestDatabase } from './test-env.js';

// Runs before each DB test file: every file starts from empty tables.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: useTestDatabase() }) });
try {
  await emptyDatabase(prisma);
} finally {
  await prisma.$disconnect();
}
