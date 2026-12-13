import type { PrismaClient } from '../generated/prisma/client.js';
import type { MarketplaceChannel } from './channel-adapters.js';

/** What a platform's token-refresh call returned; the lifetime comes from the response, never a constant (ADR 0010). */
export interface RefreshedToken {
  accessToken: string;
  refreshToken: string;
  /** Shopee `expire_in`, Lazada `expires_in`. */
  expiresInSeconds: number;
}

/** Pass `signal` to the HTTP call: it aborts before the transaction holding the lock times out. */
export type RefreshShopToken = (refreshToken: string, signal: AbortSignal) => Promise<RefreshedToken>;

/** Refresh this long before expiry, so a token is not used in its last minutes. */
const REFRESH_MARGIN_MS = 5 * 60_000;
// The refresh call runs inside the transaction holding the row lock. It must end before the
// transaction does, or the lock is released while the single-use refresh token is still in flight.
const REFRESH_CALL_TIMEOUT_MS = 20_000;
const REFRESH_TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Returns a usable access token for the shop, refreshing it first when it expires within
 * REFRESH_MARGIN_MS. The refresh runs under SELECT … FOR UPDATE on the shop's ChannelCredential
 * row and re-checks the expiry once locked, so concurrent callers spend a single-use refresh token
 * once: the others wait for the lock and read the new token.
 */
export async function withShopToken(
  prisma: PrismaClient,
  channel: MarketplaceChannel,
  shopId: string,
  refresh: RefreshShopToken,
): Promise<string> {
  const current = await prisma.channelCredential.findUnique({ where: { channel_shopId: { channel, shopId } } });
  if (!current) throw new Error(`No ${channel} credential for shop ${shopId}; authorize the shop first`);
  if (!expiresSoon(current.accessTokenExpiresAt)) return current.accessToken;

  return prisma.$transaction(
    async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: number; accessToken: string; refreshToken: string; accessTokenExpiresAt: Date }[]>`
        SELECT "id", "accessToken", "refreshToken", "accessTokenExpiresAt" FROM "ChannelCredential"
        WHERE "channel" = ${channel}::"Channel" AND "shopId" = ${shopId}
        FOR UPDATE`;
      if (!locked) throw new Error(`No ${channel} credential for shop ${shopId}; authorize the shop first`);
      if (!expiresSoon(locked.accessTokenExpiresAt)) return locked.accessToken;

      const token = await refresh(locked.refreshToken, AbortSignal.timeout(REFRESH_CALL_TIMEOUT_MS));
      await tx.channelCredential.update({
        where: { id: locked.id },
        data: {
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
          accessTokenExpiresAt: new Date(Date.now() + token.expiresInSeconds * 1000),
        },
      });
      return token.accessToken;
    },
    { timeout: REFRESH_TRANSACTION_TIMEOUT_MS },
  );
}

function expiresSoon(expiresAt: Date): boolean {
  return expiresAt.getTime() - Date.now() < REFRESH_MARGIN_MS;
}
