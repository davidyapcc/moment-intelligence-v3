import { NestFactory } from '@nestjs/core';
import { PrismaPg } from '@prisma/adapter-pg';
import { AppModule } from '../app.module.js';
import { importCatalogueFile } from '../catalogue/import-catalogue.js';
import { parseEnv } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { CHANNELS } from '../listings/listing-limits.js';
import { generateListings } from '../listings/listing-store.js';
import { createDemo } from './driver.js';
import { emptyDatabase } from './empty-database.js';

// The API the admin app's Playwright smoke test runs against (ADR 0018): stub provider and channels, a freshly
// seeded test database, and one delivered website order with a refund waiting for an admin. It stays up.

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  // It wipes the database first, so only ever a test one, and only with stubs.
  if (!new URL(env.DATABASE_URL).pathname.endsWith('_test') || env.PROVIDER_MODE !== 'stub' || env.CHANNEL_MODE !== 'stub') {
    throw new Error('The smoke server needs PROVIDER_MODE=stub, CHANNEL_MODE=stub and a DATABASE_URL ending in _test');
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  try {
    await emptyDatabase(prisma);
    await importCatalogueFile(prisma);
    for (const channel of CHANNELS) await generateListings(prisma, channel);
  } finally {
    await prisma.$disconnect();
  }

  const app = await NestFactory.create(AppModule, { rawBody: true, logger: ['error'] });
  app.enableShutdownHooks();
  await app.listen(env.PORT, '127.0.0.1');
  const demo = await createDemo(app);
  const order = await demo.placeWebsiteOrder([[await demo.product('TH'), 1]]);
  const [esim] = await demo.issue(order);
  await demo.call('POST', `/orders/${order.orderNo}/refunds`, { body: { email: demo.buyer.email, esimIds: [esim!.id] } });
  // Playwright waits for this line.
  console.log(`smoke data ready: order ${order.orderNo}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
