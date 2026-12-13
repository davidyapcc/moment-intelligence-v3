import { createHmac, timingSafeEqual } from 'node:crypto';

/** A shop API call also signs the shop's access token and id; public calls (auth included) do not. */
export interface ShopAuth {
  accessToken: string;
  shopId: string;
}

/**
 * Request signature (docs/research/shopee-open-platform.md, Request signing): lowercase hex
 * HMAC-SHA256 with the partner key over partner_id + api_path + timestamp [+ access_token + shop_id].
 */
export function signRequest(partnerKey: string, partnerId: string, path: string, timestamp: number, shop?: ShopAuth): string {
  const base = `${partnerId}${path}${timestamp}${shop ? `${shop.accessToken}${shop.shopId}` : ''}`;
  return hmacHex(partnerKey, base);
}

/** Push signature: the Authorization header is HMAC(partner key, registered callback URL + "|" + raw body). */
export function verifyPushSignature(partnerKey: string, callbackUrl: string, rawBody: Buffer, authorization: string | undefined): boolean {
  if (!authorization) return false;
  const expected = Buffer.from(hmacHex(partnerKey, Buffer.concat([Buffer.from(`${callbackUrl}|`), rawBody])));
  const given = Buffer.from(authorization.toLowerCase());
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function hmacHex(key: string, data: string | Buffer): string {
  return createHmac('sha256', key).update(data).digest('hex');
}
