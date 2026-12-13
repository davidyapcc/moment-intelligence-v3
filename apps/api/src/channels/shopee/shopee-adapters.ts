import type { Env } from '../../config/env.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { ChannelAdapters } from '../channel-adapters.js';
import type { ShopeeListingDefaults } from '../listing-defaults.js';
import { ShopeeClient } from './shopee-client.js';
import { ShopeeFeeds } from './shopee-feeds.js';
import { ShopeeListingPublisher } from './shopee-listings.js';

type ShopeeEnv = Pick<
  Env,
  'SHOPEE_PARTNER_ID' | 'SHOPEE_PARTNER_KEY' | 'SHOPEE_BASE_URL' | 'SHOPEE_SHOP_ID' | 'SHOPEE_PUSH_CALLBACK_URL'
>;

/** The real Shopee adapters for CHANNEL_MODE=http; refuses to start without the shop's settings. */
export function shopeeAdapters(env: ShopeeEnv, prisma: PrismaClient, defaults: ShopeeListingDefaults): ChannelAdapters {
  const { SHOPEE_BASE_URL: baseUrl, SHOPEE_SHOP_ID: shopId, SHOPEE_PUSH_CALLBACK_URL: callbackUrl } = env;
  if (!baseUrl || !shopId || !callbackUrl) {
    throw new Error('CHANNEL_MODE=http needs SHOPEE_BASE_URL, SHOPEE_SHOP_ID and SHOPEE_PUSH_CALLBACK_URL');
  }
  // Shopee takes partner_id as an integer; "replace-me" would go out as null and fail obscurely.
  if (!/^\d+$/.test(env.SHOPEE_PARTNER_ID)) throw new Error('CHANNEL_MODE=http needs SHOPEE_PARTNER_ID to be the numeric partner id');
  const client = new ShopeeClient(
    { baseUrl, shopId, partnerId: env.SHOPEE_PARTNER_ID, partnerKey: env.SHOPEE_PARTNER_KEY },
    prisma,
  );
  const feeds = new ShopeeFeeds(client, env.SHOPEE_PARTNER_KEY, callbackUrl);
  return { listings: new ShopeeListingPublisher(client, defaults), orders: feeds, settlements: feeds, returns: feeds };
}
