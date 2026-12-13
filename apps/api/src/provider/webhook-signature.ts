import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * The `key + value` strings of §7.5, before sorting. Arrays use their index as a path segment
 * (`data.data.0.iccid`, `data.data.0.iccidOrderList.0`): every element stays covered by the
 * signature, the rule is the same as for objects, and no JSON serialisation has to match the
 * provider's byte for byte. See ADR 0009.
 */
function flatten(value: unknown, path: string): string[] {
  if (value === null || value === undefined || value === '') return [];
  if (typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) => flatten(child, path ? `${path}.${key}` : key));
  }
  return [`${path}${String(value)}`];
}

/** The string §7.5 hashes, without the secret (the spec's example is checked in webhook-signature.spec.ts). */
export function signingString(body: Record<string, unknown>): string {
  const { sign: _, ...fields } = body;
  // Default sort compares UTF-16 code units, which is ASCII order for ASCII keys.
  return flatten(fields, '').sort().join('');
}

/** md5(secret + joined + secret) as lowercase hex (§7.5). */
export function signWebhook(body: Record<string, unknown>, secret: string): string {
  return createHash('md5').update(`${secret}${signingString(body)}${secret}`).digest('hex');
}

/**
 * True when the body's `sign` matches; compares in constant time. A match does not prove the
 * body's shape: §7.5 joins key and value with no separator, so `{ code: '0000' }` and
 * `{ code0: '000' }` sign the same. Check the body with a strict zod schema after this passes.
 */
export function verifyWebhook(body: unknown, secret: string): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const given = (body as Record<string, unknown>).sign;
  if (typeof given !== 'string') return false;
  const expected = Buffer.from(signWebhook(body as Record<string, unknown>, secret));
  const actual = Buffer.from(given);
  // Both are 32 hex chars when well formed; a length mismatch reveals nothing secret.
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
