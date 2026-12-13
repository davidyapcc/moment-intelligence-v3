import { PrismaPg } from '@prisma/adapter-pg';
import { parseEnv } from '../../config/env.js';
import { PrismaClient } from '../../generated/prisma/client.js';
import { LazadaClient } from './lazada-client.js';

// Usage: pnpm build && pnpm --filter api lazada:authorize <code>
// Exchanges the `code` Lazada redirects to after a seller authorizes the app (single use, 30 minutes)
// and saves the seller's tokens as its LAZADA ChannelCredential. Re-running it replaces them.

const code = process.argv[2];
if (!code) {
  console.error('Usage: lazada:authorize <code>');
  process.exit(1);
}

const env = parseEnv(process.env);
const client = new LazadaClient({ appKey: env.LAZADA_APP_KEY, appSecret: env.LAZADA_APP_SECRET });
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });

try {
  const token = await client.createToken(code);
  if (!token.sellerId) throw new Error('This authorization has no Malaysian (my) seller');
  const tokens = {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    accessTokenExpiresAt: new Date(Date.now() + token.expiresInSeconds * 1000),
  };
  await prisma.channelCredential.upsert({
    where: { channel_shopId: { channel: 'LAZADA', shopId: token.sellerId } },
    create: { channel: 'LAZADA', shopId: token.sellerId, ...tokens },
    update: tokens,
  });
  const refreshDays = Math.floor(token.refreshExpiresInSeconds / 86_400);
  console.log(`Lazada seller ${token.sellerId} authorized; authorize again within ${refreshDays} days.`);
  if (env.LAZADA_SELLER_ID !== token.sellerId) console.log(`Set LAZADA_SELLER_ID="${token.sellerId}" to use this seller.`);
} finally {
  await prisma.$disconnect();
}
