import { PrismaPg } from '@prisma/adapter-pg';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { envSchema } from './config/env.js';
import { PrismaClient } from './generated/prisma/client.js';
import { toTableRow } from './profit/format-report.js';
import { profitReport, reportQuerySchema } from './profit/profit-report.js';

// Prints the profit report from DATABASE_URL (ADR 0017), the same rows as GET /admin/reports/profit.
// pnpm report:profit [--from 2026-01-01] [--to 2026-01-31] [--channel SHOPEE]

const { values } = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string' }, channel: { type: 'string' } } });
const query = reportQuerySchema.safeParse(values);
if (!query.success) {
  console.error(z.prettifyError(query.error));
  process.exit(1);
}
const connectionString = envSchema.shape.DATABASE_URL.parse(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

try {
  const rows = await profitReport(prisma, query.data);
  if (rows.length === 0) console.log('No paid orders in this range.');
  else console.table(rows.map(toTableRow));
} finally {
  await prisma.$disconnect();
}
