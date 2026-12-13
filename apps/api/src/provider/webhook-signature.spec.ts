import { createHash } from 'node:crypto';
import { signingString, signWebhook, verifyWebhook } from './webhook-signature.js';

const SECRET = 'webhook-secret';

const profileEvent = {
  code: '0000',
  msg: 'success',
  timestamp: '2025-11-12T09:00:02Z',
  data: {
    eventType: 4,
    businessType: 'ESIM',
    data: [
      {
        iccid: '8997250230000111194',
        state: 'Installed',
        installDevice: '',
        installCount: '1',
        installTime: null,
        iccidOrderList: ['PV1', 'PV2'],
      },
    ],
  },
};

describe('signingString', () => {
  it('matches the spec example: sign dropped, key+value pairs sorted in ASCII order', () => {
    expect(signingString({ foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' })).toBe('bar2foo1foo_bar3foobar4');
  });

  it('flattens nested objects with dot paths and arrays with index paths, skipping null and empty values', () => {
    expect(signingString(profileEvent)).toBe(
      [
        'code0000',
        'data.businessTypeESIM',
        'data.data.0.iccid8997250230000111194',
        'data.data.0.iccidOrderList.0PV1',
        'data.data.0.iccidOrderList.1PV2',
        'data.data.0.installCount1',
        'data.data.0.stateInstalled',
        'data.eventType4',
        'msgsuccess',
        'timestamp2025-11-12T09:00:02Z',
      ].join(''),
    );
  });
});

describe('signWebhook', () => {
  it('is md5(secret + joined + secret) in lowercase hex', () => {
    const expected = createHash('md5').update(`${SECRET}bar2foo1foo_bar3foobar4${SECRET}`).digest('hex');
    expect(signWebhook({ foo: 1, bar: 2, foo_bar: 3, foobar: 4 }, SECRET)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('verifyWebhook', () => {
  const signed = { ...profileEvent, sign: signWebhook(profileEvent, SECRET) };

  it('accepts a correctly signed body, also after null and empty fields are added', () => {
    expect(verifyWebhook(signed, SECRET)).toBe(true);
    expect(verifyWebhook({ ...signed, extra: null, other: '' }, SECRET)).toBe(true);
  });

  it('rejects a tampered array element', () => {
    const tampered = structuredClone(signed);
    tampered.data.data[0].iccidOrderList[1] = 'PV3';
    expect(verifyWebhook(tampered, SECRET)).toBe(false);
  });

  it('rejects a tampered top-level field', () => {
    expect(verifyWebhook({ ...signed, code: '5044' }, SECRET)).toBe(false);
  });

  it.each([
    ['the wrong secret', signed, 'other-secret'],
    ['a missing sign', profileEvent, SECRET],
    ['a sign of the wrong length', { ...signed, sign: signed.sign.slice(1) }, SECRET],
    ['an uppercase sign', { ...signed, sign: signed.sign.toUpperCase() }, SECRET],
    ['a non-object body', 'not json', SECRET],
  ])('rejects %s', (_, body, secret) => {
    expect(verifyWebhook(body, secret)).toBe(false);
  });
});
