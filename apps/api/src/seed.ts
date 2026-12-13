import { PrismaPg } from '@prisma/adapter-pg';
import { importCatalogueFile } from './catalogue/import-catalogue.js';
import { envSchema } from './config/env.js';
import { PrismaClient } from './generated/prisma/client.js';

// Loads the provider catalogue into DATABASE_URL. Safe to re-run: unchanged products are not touched.
// The db:seed script loads the repo-root .env with --env-file-if-exists; in Docker, compose sets the variables.

const connectionString = envSchema.shape.DATABASE_URL.parse(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

try {
  const { rejected, ...counts } = await importCatalogueFile(prisma);
  console.log('Provider catalogue imported:', counts);
  if (rejected.length > 0) {
    console.error(`${rejected.length} rows rejected (discontinuing skipped):`, rejected);
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}
