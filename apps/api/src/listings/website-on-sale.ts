import type { Prisma } from '../generated/prisma/client.js';

/** What the website sells: the shop page lists exactly the variations `POST /orders` accepts. */
export const WEBSITE_ON_SALE = { channel: 'WEBSITE', providerProduct: { status: 'ACTIVE' } } satisfies Prisma.VariationWhereInput;
