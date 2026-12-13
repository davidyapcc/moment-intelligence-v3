import { PrismaPg } from '@prisma/adapter-pg';
import { envSchema } from './config/env.js';
import { PrismaClient } from './generated/prisma/client.js';
import { queueUnpublished } from './publishing/listing-queue.js';

// Queues every Shopee and Lazada listing never yet queued (ADR 0014); a running app publishes them. Safe to re-run.

const connectionString = envSchema.shape.DATABASE_URL.parse(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

try {
  console.log('Listings queued to publish:', await queueUnpublished(prisma));
} finally {
  await prisma.$disconnect();
}
