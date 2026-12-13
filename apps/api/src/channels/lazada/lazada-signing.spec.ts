import { createHmac } from 'node:crypto';
import { signLazadaPush, signLazadaRequest, verifyLazadaPush } from './lazada-signing.js';

describe('signLazadaRequest', () => {
  it("matches Lazada's documented vector (DOC 108069)", () => {
    const params = { app_key: '123456', access_token: 'test', timestamp: '1517820392000', sign_method: 'sha256', order_id: '1234' };

    expect(signLazadaRequest('/order/get', params, 'helloworld')).toBe(
      '4190D32361CFB9581350222F345CB77F3B19F0E31D162316848A2C1FFD5FAB4A',
    );
  });

  it('ignores sign and empty values, so re-signing signed parameters gives the same sign', () => {
    const params = { app_key: '123456', access_token: 'test', timestamp: '1517820392000', sign_method: 'sha256', order_id: '1234' };

    expect(signLazadaRequest('/order/get', { ...params, sign: 'X', note: '' }, 'helloworld')).toBe(
      signLazadaRequest('/order/get', params, 'helloworld'),
    );
  });
});

describe('verifyLazadaPush', () => {
  const rawBody = Buffer.from('{"seller_id":"1","message_type":0,"data":{},"timestamp":1}');
  const lowercase = createHmac('sha256', 'secret').update(`app${rawBody.toString()}`).digest('hex');

  it('signs app key + raw body in lowercase hex', () => {
    expect(signLazadaPush(rawBody, 'app', 'secret')).toBe(lowercase);
  });

  it('accepts the signature in either case', () => {
    expect(verifyLazadaPush(rawBody, lowercase, 'app', 'secret')).toBe(true);
    expect(verifyLazadaPush(rawBody, lowercase.toUpperCase(), 'app', 'secret')).toBe(true);
  });

  it('rejects a changed body, another app key, a missing header and a truncated signature', () => {
    expect(verifyLazadaPush(Buffer.from(`${rawBody.toString()} `), lowercase, 'app', 'secret')).toBe(false);
    expect(verifyLazadaPush(rawBody, lowercase, 'other-app', 'secret')).toBe(false);
    expect(verifyLazadaPush(rawBody, undefined, 'app', 'secret')).toBe(false);
    expect(verifyLazadaPush(rawBody, lowercase.slice(1), 'app', 'secret')).toBe(false);
  });
});
