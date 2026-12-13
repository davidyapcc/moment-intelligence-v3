import { createHmac, timingSafeEqual } from 'node:crypto';

// docs/research/lazada-open-platform.md, Request signing and Push.

/**
 * The `sign` of an API call: the path followed by every parameter (except `sign` and empty
 * values) as `name + value`, sorted by name, HMAC-SHA256 with the app secret, uppercase hex.
 */
export function signLazadaRequest(path: string, params: Record<string, string>, appSecret: string): string {
  const pairs = Object.entries(params)
    .filter(([name, value]) => name !== 'sign' && name !== '' && value !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => name + value);
  return createHmac('sha256', appSecret).update(path + pairs.join('')).digest('hex').toUpperCase();
}

/** A push's `Authorization` header: HMAC-SHA256(app secret, app key + raw body), lowercase hex. */
export function signLazadaPush(rawBody: Buffer, appKey: string, appSecret: string): string {
  return createHmac('sha256', appSecret).update(appKey).update(rawBody).digest('hex');
}

/** Checks a push signature over the exact raw body; the hex is compared case-insensitively. */
export function verifyLazadaPush(rawBody: Buffer, authorization: unknown, appKey: string, appSecret: string): boolean {
  if (typeof authorization !== 'string') return false;
  const given = Buffer.from(authorization.trim().toLowerCase());
  const expected = Buffer.from(signLazadaPush(rawBody, appKey, appSecret));
  return given.length === expected.length && timingSafeEqual(given, expected);
}
