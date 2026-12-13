import { PrismaPg } from '@prisma/adapter-pg';
import { withShopToken, type RefreshedToken } from '../src/channels/shop-token.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { useTestDatabase } from './test-env.js';

// The lock is a database behaviour, so this runs against Postgres.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: useTestDatabase() }) });
const SHOP = 'shop-1';
const HOUR_MS = 3_600_000;

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.channelCredential.deleteMany();
});

function saveCredential(expiresInMs: number) {
  return prisma.channelCredential.create({
    data: {
      channel: 'SHOPEE',
      shopId: SHOP,
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      accessTokenExpiresAt: new Date(Date.now() + expiresInMs),
    },
  });
}

/** A refresh that takes a while and fails if it is handed a refresh token twice (Shopee's are single-use). */
function singleUseRefresh() {
  const spent = new Set<string>();
  return vi.fn(async (refreshToken: string): Promise<RefreshedToken> => {
    if (spent.has(refreshToken)) throw new Error(`refresh token ${refreshToken} spent twice`);
    spent.add(refreshToken);
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSeconds: 14_400 };
  });
}

describe('withShopToken', () => {
  it('returns the stored token without refreshing while it is valid', async () => {
    await saveCredential(HOUR_MS);
    const refresh = singleUseRefresh();

    await expect(withShopToken(prisma, 'SHOPEE', SHOP, refresh)).resolves.toBe('old-access');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes once when two callers find the token expiring at the same time', async () => {
    await saveCredential(60_000);
    const refresh = singleUseRefresh();

    const tokens = await Promise.all([
      withShopToken(prisma, 'SHOPEE', SHOP, refresh),
      withShopToken(prisma, 'SHOPEE', SHOP, refresh),
    ]);

    expect(tokens).toEqual(['new-access', 'new-access']);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith('old-refresh', expect.any(AbortSignal));
  });

  it('passes the refresh an abort signal for its HTTP call', async () => {
    await saveCredential(-HOUR_MS);
    let signal: AbortSignal | undefined;

    await withShopToken(prisma, 'SHOPEE', SHOP, async (_token, given) => {
      signal = given;
      return { accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSeconds: 14_400 };
    });

    expect(signal?.aborted).toBe(false);
  });

  it('stores the rotated tokens with the expiry from the response', async () => {
    await saveCredential(-HOUR_MS);
    const before = Date.now();

    await withShopToken(prisma, 'SHOPEE', SHOP, singleUseRefresh());

    const saved = await prisma.channelCredential.findUniqueOrThrow({ where: { channel_shopId: { channel: 'SHOPEE', shopId: SHOP } } });
    expect(saved).toMatchObject({ accessToken: 'new-access', refreshToken: 'new-refresh' });
    const lifetimeMs = saved.accessTokenExpiresAt.getTime() - before;
    expect(lifetimeMs).toBeGreaterThanOrEqual(14_400_000);
    expect(lifetimeMs).toBeLessThan(14_400_000 + 5_000);
  });

  it('keeps the old tokens when the refresh fails', async () => {
    await saveCredential(-HOUR_MS);

    await expect(
      withShopToken(prisma, 'SHOPEE', SHOP, () => Promise.reject(new Error('error_auth'))),
    ).rejects.toThrow('error_auth');

    const saved = await prisma.channelCredential.findFirstOrThrow();
    expect(saved).toMatchObject({ accessToken: 'old-access', refreshToken: 'old-refresh' });
  });

  it('fails clearly when the shop was never authorized', async () => {
    await expect(withShopToken(prisma, 'LAZADA', SHOP, singleUseRefresh())).rejects.toThrow(
      'No LAZADA credential for shop shop-1',
    );
  });
});
