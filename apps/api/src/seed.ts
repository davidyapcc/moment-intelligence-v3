import { PrismaPg } from '@prisma/adapter-pg';
import { importCatalogueFile } from './catalogue/import-catalogue.js';
import { envSchema } from './config/env.js';
import { PrismaClient } from './generated/prisma/client.js';
import { CHANNELS } from './listings/listing-limits.js';
import { generateListings } from './listings/listing-store.js';
import { queueUnpublished } from './publishing/listing-queue.js';

// Loads the provider catalogue into DATABASE_URL, then each channel's listings if it has none (ADR 0008).
// Safe to re-run: unchanged products are not touched and existing listings are kept.
// The db:seed script loads the repo-root .env with --env-file-if-exists; in Docker, compose sets the variables.

const connectionString = envSchema.shape.DATABASE_URL.parse(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

try {
  const { rejected, ...counts } = await importCatalogueFile(prisma);
  console.log('Provider catalogue imported:', counts);
  if (rejected.length > 0) {
    console.error(`${rejected.length} rows rejected (discontinuing skipped):`, rejected);
    process.exitCode = 1;
  } else {
    // Listings are built once, so never from a catalogue with rejected rows: those products would stay unlisted.
    for (const channel of CHANNELS) console.log('Listings:', await generateListings(prisma, channel));
    // Queue only: a running app publishes them.
    console.log('Listings queued to publish:', await queueUnpublished(prisma));
  }
} finally {
  await prisma.$disconnect();
}
