import { createHmac } from 'node:crypto';
import { signRequest, verifyPushSignature } from './shopee-signing.js';

// NOT from Shopee's docs: DG16's worked example never gives its partner key, so these signatures
// were computed by us with the sandbox key printed in DG20's Go demo (docs/research/shopee-open-platform.md).
const KEY = '1391fd986fe8ec7569bebed75b0c33ee35eb5a305bed7038657a5cd5f75b1c88';

describe('signRequest', () => {
  it('signs a shop call over partner_id, path, timestamp, access_token and shop_id (self-computed vector)', () => {
    const shop = { accessToken: '59777174636562737266615546704c6d', shopId: '14701711' };

    expect(signRequest(KEY, '2001887', '/api/v2/shop/get_shop_info', 1655714431, shop)).toBe(
      '87407e32ecf3a44d7b7262be1fe2a80a3ac0f71b11ceddc74c984d308afb5aa6',
    );
  });

  it('signs a public call over partner_id, path and timestamp only (self-computed vector)', () => {
    expect(signRequest(KEY, '2001887', '/api/v2/public/get_shops_by_partner', 1655714431)).toBe(
      '1c35e367d9270ebea7f4aba889457b2e9f2ab8ab7b7b422bc9afa7c794612b12',
    );
  });
});

describe('verifyPushSignature', () => {
  const url = 'https://api.example.com/webhooks/shopee';
  const body = Buffer.from('{"code":3,"shop_id":1,"timestamp":2,"data":{}}');
  const signature = createHmac('sha256', KEY).update(`${url}|${body.toString()}`).digest('hex');

  it('accepts the HMAC of the registered callback URL, "|" and the raw body, in either case', () => {
    expect(verifyPushSignature(KEY, url, body, signature)).toBe(true);
    expect(verifyPushSignature(KEY, url, body, signature.toUpperCase())).toBe(true);
  });

  it('rejects another URL, a changed body, a missing or malformed header', () => {
    expect(verifyPushSignature(KEY, `${url}/`, body, signature)).toBe(false);
    expect(verifyPushSignature(KEY, url, Buffer.from(`${body.toString()} `), signature)).toBe(false);
    expect(verifyPushSignature(KEY, url, body, undefined)).toBe(false);
    expect(verifyPushSignature(KEY, url, body, 'abc')).toBe(false);
  });
});
