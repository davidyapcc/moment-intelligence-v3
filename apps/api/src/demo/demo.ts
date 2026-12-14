import { NestFactory } from '@nestjs/core';
import assert from 'node:assert/strict';
import { AppModule } from '../app.module.js';
import { toTableRow } from '../profit/format-report.js';
import { malaysianDay } from '../profit/malaysian-day.js';
import type { ProfitReportRow } from '../profit/profit-report.js';
import { createDemo } from './driver.js';
import { duplicateWebhook, providerFailure, shopeeOrder, websiteOrder } from './order-scenarios.js';
import { lateWebhook, lazadaRefunds, shopeeRefunds, websiteRefunds } from './refund-scenarios.js';

// Walks through every scenario against the running app, in-process, with stub provider and channels:
// only Postgres and Redis are needed. Uses the seeded DATABASE_URL and fresh order ids, so it can be re-run.
// The pnpm demo script loads the repo-root .env.

async function main(): Promise<void> {
  // With real clients this would buy real eSIMs; with stubs on a real database it would fake them.
  if (process.env.PROVIDER_MODE !== 'stub' || (process.env.CHANNEL_MODE ?? 'stub') !== 'stub') {
    throw new Error('pnpm demo drives stubs only: set PROVIDER_MODE=stub and CHANNEL_MODE=stub, on a development database');
  }
  const app = await NestFactory.create(AppModule, { rawBody: true, logger: ['error'] });
  try {
    await app.listen(0, '127.0.0.1');
    const demo = await createDemo(app);
    const th = await demo.product('TH');
    const sg = await demo.product('SG');

    await websiteOrder(demo, th);
    const shopee = await shopeeOrder(demo, th, sg);
    await duplicateWebhook(demo, th);
    await providerFailure(demo, th);
    await websiteRefunds(demo, th);
    await shopeeRefunds(demo, shopee, th, sg);
    await lazadaRefunds(demo, th);
    await lateWebhook(demo, th);

    demo.step('16. Report: profit by day x channel x destination, with refund rate');
    const today = malaysianDay(new Date());
    const { rows } = await demo.admin<{ rows: ProfitReportRow[] }>('GET', `reports/profit?from=${today}&to=${today}`);
    demo.say(`GET /admin/reports/profit for ${today} (Malaysia), MYR; every order of the day, earlier runs included`);
    console.table(rows.map(toTableRow));
    const groups = new Set(rows.map((row) => `${row.channel} ${row.destination}`));
    for (const group of ['WEBSITE TH', 'SHOPEE TH', 'SHOPEE SG', 'LAZADA TH']) assert.ok(groups.has(group), `No ${group} row`);
    demo.say('The same table any time: pnpm report:profit');
    demo.say('Listing grouping: pnpm listings:print');
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
