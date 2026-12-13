import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env itself. Variables already set (e.g. by the test setup) win.
if (existsSync('../../.env')) process.loadEnvFile('../../.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` needs no database (it runs on install, in Docker too), so only commands that connect need the URL.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
