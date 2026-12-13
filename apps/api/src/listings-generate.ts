import { PrismaPg } from '@prisma/adapter-pg';
import { envSchema } from './config/env.js';
import { PrismaClient } from './generated/prisma/client.js';
import { CHANNELS } from './listings/listing-limits.js';
import { generateListings } from './listings/listing-store.js';

// Saves listings and variations for every channel that has none yet (ADR 0008). Safe to re-run.

const connectionString = envSchema.shape.DATABASE_URL.parse(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

try {
  for (const channel of CHANNELS) console.log(await generateListings(prisma, channel));
} finally {
  await prisma.$disconnect();
}
