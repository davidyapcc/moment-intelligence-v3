import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpProviderClient } from './http-provider-client.js';
import { ProviderError } from './provider-client.js';

interface Call {
  path: string;
  authorization?: string;
  body: Record<string, unknown>;
}

interface Reply {
  status?: number;
  body: unknown;
  delayMs?: number;
}

const ok = (data: unknown): Reply => ({ body: { code: '0000', msg: 'success', subCode: '', subMsg: '', data } });
const fail = (code: string, subCode = ''): Reply => ({ body: { code, msg: 'failed', subCode, subMsg: 'failed' } });
const token = (accessToken: string, expires = 86400): Reply => ok({ accessToken, expires });

/** A fake provider over real HTTP: each path answers from its own queue of replies. */
describe('HttpProviderClient', () => {
  let server: Server;
  let baseUrl: string;
  let calls: Call[];
  let replies: Map<string, Reply[]>;

  const reply = (path: string, ...queued: Reply[]): void => {
    replies.set(path, [...(replies.get(path) ?? []), ...queued]);
  };
  const client = (timeoutMs?: number): HttpProviderClient =>
    new HttpProviderClient(
      { PROVIDER_BASE_URL: `${baseUrl}/openapi/`, PROVIDER_ACCOUNT_ID: 'CHANNEL_001', PROVIDER_SECRET: 's3cret' },
      timeoutMs,
    );
  const callsTo = (path: string): Call[] => calls.filter((call) => call.path === path);

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        const path = (req.url ?? '').replace('/openapi', '');
        calls.push({ path, authorization: req.headers.authorization, body: JSON.parse(raw) });
        const next = replies.get(path)?.shift() ?? { status: 404, body: {} };
        setTimeout(() => {
          res.writeHead(next.status ?? 200, { 'content-type': 'application/json' });
          res.end(typeof next.body === 'string' ? next.body : JSON.stringify(next.body));
        }, next.delayMs ?? 0);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    calls = [];
    replies = new Map();
  });

  describe('createOrder', () => {
    it('gets a token once, sends it as a bearer token and returns the orderNo', async () => {
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/create', ok({ orderNo: 'PV1' }), ok({ orderNo: 'PV2' }));
      const provider = client();

      expect(await provider.createOrder('A-0021', 'SHP-1-1', 'key-1')).toBe('PV1');
      expect(await provider.createOrder('A-0021', 'SHP-1-2', 'key-2')).toBe('PV2');

      expect(callsTo('/oauth/token')).toEqual([
        { path: '/oauth/token', authorization: undefined, body: { accountId: 'CHANNEL_001', secret: 's3cret' } },
      ]);
      expect(callsTo('/eSIMApi/v2/order/create')[0]).toEqual({
        path: '/eSIMApi/v2/order/create',
        authorization: 'Bearer tok-1',
        body: { productCode: 'A-0021', channelOrderNo: 'SHP-1-1', idempotencyKey: 'key-1' },
      });
    });

    it('shares one token request between concurrent calls', async () => {
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/create', ok({ orderNo: 'PV1' }), ok({ orderNo: 'PV2' }));
      const provider = client();

      await Promise.all([provider.createOrder('A', 'C-1', 'k-1'), provider.createOrder('A', 'C-2', 'k-2')]);

      expect(callsTo('/oauth/token')).toHaveLength(1);
    });

    it('gets a new token when the cached one is about to expire', async () => {
      reply('/oauth/token', token('tok-1', 30), token('tok-2', 30));
      reply('/eSIMApi/v2/order/create', ok({ orderNo: 'PV1' }), ok({ orderNo: 'PV2' }));
      const provider = client();

      await provider.createOrder('A', 'C-1', 'k-1');
      await provider.createOrder('A', 'C-2', 'k-2');

      expect(callsTo('/eSIMApi/v2/order/create').map((call) => call.authorization)).toEqual([
        'Bearer tok-1',
        'Bearer tok-2',
      ]);
    });

    it.each(['2003', '2004'])('gets a new token and retries once on code %s', async (code) => {
      reply('/oauth/token', token('tok-1'), token('tok-2'));
      reply('/eSIMApi/v2/order/create', fail(code), ok({ orderNo: 'PV1' }));

      expect(await client().createOrder('A', 'C-1', 'k-1')).toBe('PV1');

      const creates = callsTo('/eSIMApi/v2/order/create');
      expect(creates.map((call) => call.authorization)).toEqual(['Bearer tok-1', 'Bearer tok-2']);
      expect(creates[1]?.body).toEqual(creates[0]?.body);
    });

    it('gives up after one token refresh', async () => {
      reply('/oauth/token', token('tok-1'), token('tok-2'));
      reply('/eSIMApi/v2/order/create', fail('2003'), fail('2003'));

      await expect(client().createOrder('A', 'C-1', 'k-1')).rejects.toMatchObject({ code: '2003', retryable: true });
      expect(callsTo('/eSIMApi/v2/order/create')).toHaveLength(2);
    });
  });

  describe('error mapping', () => {
    it.each<[string, Reply]>([
      ['2000 service unavailable', fail('2000')],
      ['0429 too many requests', fail('0429')],
      ['subCode 5000 still processing', fail('5000', '5000')],
      ['an unknown code', fail('9999')],
      ['HTTP 503', { status: 503, body: {} }],
      ['a body that is not JSON', { body: '<html>bad gateway</html>' }],
      ['a success without an orderNo', ok({})],
    ])('treats %s as retryable', async (_, failure) => {
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/create', failure);

      await expect(client().createOrder('A', 'C-1', 'k-1')).rejects.toMatchObject({ retryable: true });
    });

    it('treats a timeout as retryable', async () => {
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/create', { ...ok({ orderNo: 'PV1' }), delayMs: 500 });

      await expect(client(100).createOrder('A', 'C-1', 'k-1')).rejects.toMatchObject({ retryable: true });
    });

    it.each(['4001', '4009', '4010', '4013', '5013'])('treats subCode %s as permanent', async (subCode) => {
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/create', fail('5000', subCode));

      const error = await client()
        .createOrder('A', 'C-1', 'k-1')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ retryable: false, code: '5000', subCode });
    });

    it('treats a parameter error (1003) as permanent', async () => {
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/create', fail('1003'));

      await expect(client().createOrder('A', 'C-1', 'k-1')).rejects.toMatchObject({ retryable: false, code: '1003' });
    });

    it('treats a refused token request as retryable, since no order reached the provider', async () => {
      reply('/oauth/token', fail('2001'));

      await expect(client().createOrder('A', 'C-1', 'k-1')).rejects.toMatchObject({ retryable: true, code: '2001' });
      expect(callsTo('/eSIMApi/v2/order/create')).toHaveLength(0);
    });

    it('reads the error code of a non-2xx reply', async () => {
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/create', { ...fail('1003'), status: 400 });

      await expect(client().createOrder('A', 'C-1', 'k-1')).rejects.toMatchObject({ retryable: false, code: '1003' });
    });

    it('replaces the token when code 2003 comes with HTTP 401', async () => {
      reply('/oauth/token', token('tok-1'), token('tok-2'));
      reply('/eSIMApi/v2/order/create', { ...fail('2003'), status: 401 }, ok({ orderNo: 'PV1' }));

      expect(await client().createOrder('A', 'C-1', 'k-1')).toBe('PV1');
      expect(callsTo('/oauth/token')).toHaveLength(2);
    });
  });

  describe('findOrders', () => {
    it('accepts null for fields the provider has not filled in yet', async () => {
      const order = { orderNo: 'PV1', channelOrderNo: 'SHP-1-1', qrCode: null, cardInfo: null, orderStatus: null };
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/orders', ok({ list: [order] }));

      expect(await client().findOrders({ orderNo: 'PV1' })).toEqual([order]);
    });

    it('looks orders up by channelOrderNo and returns them without unknown fields', async () => {
      const order = {
        orderNo: 'PV1',
        channelOrderNo: 'SHP-1-1',
        orderStatus: 'NOTACTIVE',
        qrCode: 'LPA:1$rsp.provider.example$ABC',
        cardInfo: { iccid: '89852342714026530002' },
      };
      reply('/oauth/token', token('tok-1'));
      reply('/eSIMApi/v2/order/orders', ok({ list: [{ ...order, somethingNew: true }] }));

      expect(await client().findOrders({ channelOrderNo: 'SHP-1-1' })).toEqual([order]);
      expect(callsTo('/eSIMApi/v2/order/orders')[0]?.body).toEqual({ channelOrderNo: 'SHP-1-1' });
    });
  });
});
