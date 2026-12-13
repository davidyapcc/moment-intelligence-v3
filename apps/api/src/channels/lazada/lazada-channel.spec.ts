import { Logger } from '@nestjs/common';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ListingDraft } from '../channel-adapters.js';
import { LISTING_DEFAULTS } from '../listing-defaults.js';
import { LazadaChannel } from './lazada-channel.js';
import { LazadaClient, LazadaError } from './lazada-client.js';
import { signLazadaPush, signLazadaRequest } from './lazada-signing.js';

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, string>;
  /** Whether `sign` matches the path and every other parameter. */
  isSigned: boolean;
}

interface Reply {
  status?: number;
  body: unknown;
  delayMs?: number;
}

const APP_KEY = '123456';
const APP_SECRET = 'helloworld';
const ok = (data: unknown): Reply => ({ body: { code: '0', data, request_id: 'req-1' } });
const fail = (code: string | number, type = 'ISV', status = 200): Reply => ({
  status,
  body: { type, code, message: 'failed', request_id: 'req-2' },
});
const DAY = 86_400;
const tokenReply = (refreshExpiresIn: number | string = 2_592_000, expiresIn: number | string = '604800'): Reply => ({
  body: {
    code: '0',
    access_token: 'acc-2',
    refresh_token: 'ref-2',
    expires_in: expiresIn,
    refresh_expires_in: refreshExpiresIn,
    country_user_info_list: [
      { country: 'sg', seller_id: '1001', user_id: '1' },
      { country: 'my', seller_id: '2002', user_id: '2' },
    ],
  },
});

/** A fake Lazada over real HTTP: each path answers from its own queue, and every call's signature is checked. */
describe('Lazada client and channel over HTTP', () => {
  let server: Server;
  let baseUrl: string;
  let calls: Call[];
  let replies: Map<string, Reply[]>;

  const reply = (path: string, ...queued: Reply[]): void => {
    replies.set(path, [...(replies.get(path) ?? []), ...queued]);
  };
  const client = (timeoutMs?: number): LazadaClient =>
    new LazadaClient({ appKey: APP_KEY, appSecret: APP_SECRET, apiUrl: `${baseUrl}/rest/`, authUrl: `${baseUrl}/auth`, timeoutMs });
  const channel = (): LazadaChannel => new LazadaChannel(client(), async () => 'acc-1', LISTING_DEFAULTS.LAZADA);
  const callsTo = (path: string): Call[] => calls.filter((call) => call.path === path);
  const payloadOf = (call: Call | undefined) => JSON.parse(call!.body.payload!).Request.Product;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        const url = new URL(req.url ?? '', 'http://local');
        const path = url.pathname.replace(/^\/(rest|auth)/, '');
        const query = Object.fromEntries(url.searchParams);
        const body = Object.fromEntries(new URLSearchParams(raw));
        const all = { ...query, ...body };
        const isSigned = all.sign === signLazadaRequest(path, all, APP_SECRET);
        calls.push({ method: req.method ?? '', path, query, body, isSigned });
        const next = replies.get(path)?.shift() ?? { status: 404, body: 'not found' };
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

  describe('LazadaClient', () => {
    it('signs a POST with system parameters in the query and business parameters in the body', async () => {
      reply('/order/get', ok({}));

      await client().call('POST', '/order/get', { order_id: '1234' }, 'acc-1');

      const [call] = calls;
      expect(call).toMatchObject({ method: 'POST', isSigned: true, body: { order_id: '1234' } });
      expect(call!.query).toMatchObject({ app_key: APP_KEY, access_token: 'acc-1', sign_method: 'sha256' });
      expect(Math.abs(Number(call!.query.timestamp) - Date.now())).toBeLessThan(5_000);
      expect(call!.query.sign).toMatch(/^[0-9A-F]{64}$/);
    });

    it('sends every parameter of a GET in the query', async () => {
      reply('/order/get', ok({}));

      await client().call('GET', '/order/get', { order_id: '1234' }, 'acc-1');

      expect(calls[0]).toMatchObject({ method: 'GET', isSigned: true, body: {}, query: { order_id: '1234', access_token: 'acc-1' } });
    });

    it('creates a token on the auth host without an access token, reading both lifetimes and the MY seller', async () => {
      reply('/auth/token/create', tokenReply('2592000'));

      expect(await client().createToken('code-1')).toEqual({
        accessToken: 'acc-2',
        refreshToken: 'ref-2',
        expiresInSeconds: 604800,
        refreshExpiresInSeconds: 2592000,
        sellerId: '2002',
      });
      expect(calls[0]).toMatchObject({ path: '/auth/token/create', isSigned: true, body: { code: 'code-1' } });
      expect(calls[0]!.query.access_token).toBeUndefined();
    });

    it('names no seller when the authorization has no Malaysian seller', async () => {
      reply('/auth/token/create', { body: { ...(tokenReply().body as object), country_user_info_list: [{ country: 'sg', seller_id: '1001' }] } });

      expect((await client().createToken('code-1')).sellerId).toBeNull();
    });

    it('refreshes a token, passing the remaining refresh lifetime through unchanged', async () => {
      reply('/auth/token/refresh', tokenReply(1_000_000));

      const token = await client().refreshToken('ref-1', new AbortController().signal);

      expect(token).toMatchObject({ accessToken: 'acc-2', refreshToken: 'ref-2', expiresInSeconds: 604800, refreshExpiresInSeconds: 1_000_000 });
      expect(calls[0]!.body).toEqual({ refresh_token: 'ref-1' });
    });

    it('warns when the refresh token has under a week left past the next access token, since refreshing never extends it', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      reply('/auth/token/refresh', tokenReply(3 * 3600), tokenReply(30 * 86_400));

      await client().refreshToken('ref-1');
      await client().refreshToken('ref-1');

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toMatch(/seller 2002 ends in 3 h/);
      warn.mockRestore();
    });

    it('warns at the last refresh before the deadline with Lazada-sized lifetimes (30-day access, 180-day refresh)', () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      // Refreshes come once per 30-day access token: at 180, 150, ... 60 and 30 days of refresh life left.
      reply('/auth/token/refresh', tokenReply(60 * DAY, 30 * DAY), tokenReply(36 * DAY, 30 * DAY));

      return client()
        .refreshToken('ref-1')
        .then(() => client().refreshToken('ref-1'))
        .then(() => {
          // 60 days outlive the next access token by a week; 36 days do not, so the seller hears of it ~5 weeks early.
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls[0]![0]).toMatch(/ends in 864 h/);
          warn.mockRestore();
        });
    });

    it("stops a refresh when withShopToken's signal fires", async () => {
      reply('/auth/token/refresh', { ...tokenReply(), delayMs: 500 });

      const refresh = client().refreshToken('ref-1', AbortSignal.timeout(50));

      await expect(refresh).rejects.toMatchObject({ retryable: true });
    });

    it.each([
      ['ApiCallLimit', 'ISV', true],
      ['AppApiCallLimit', 'ISV', true],
      ['SellerCallLimit', 'ISV', true],
      ['SYS_REQUEST_TOO_FAST', 'SYSTEM', true],
      ['ISP.service-unavailable', 'ISP', true],
      ['IllegalAccessToken', 'SYSTEM', false],
      ['MissingParameter', 'ISV', false],
      [5, 'ISV', false],
    ] as const)('maps error %s (%s) to retryable=%s', async (code, type, retryable) => {
      reply('/order/get', fail(code, type));

      const error = await client().call('GET', '/order/get', {}, 'acc-1').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LazadaError);
      expect(error).toMatchObject({ retryable, code: String(code), type });
      expect((error as Error).message).toContain('req-2');
    });

    it('treats 5xx, timeouts, network errors and garbled replies as retryable', async () => {
      reply('/a', { status: 502, body: 'bad gateway' });
      reply('/b', { ...ok({}), delayMs: 300 });
      reply('/c', { body: '<html>oops</html>' });

      await expect(client().call('GET', '/a', {}, 't')).rejects.toMatchObject({ retryable: true });
      await expect(client(50).call('GET', '/b', {}, 't')).rejects.toMatchObject({ retryable: true });
      await expect(client().call('GET', '/c', {}, 't')).rejects.toMatchObject({ retryable: true });
      const unreachable = new LazadaClient({ appKey: APP_KEY, appSecret: APP_SECRET, apiUrl: 'http://127.0.0.1:1' });
      await expect(unreachable.call('GET', '/d', {}, 't')).rejects.toMatchObject({ retryable: true });
    });

    it('treats a 4xx without a Lazada envelope as permanent', async () => {
      reply('/a', { status: 403, body: 'forbidden' });

      await expect(client().call('GET', '/a', {}, 't')).rejects.toMatchObject({ retryable: false });
    });
  });

  describe('ListingPublisher', () => {
    const listing: ListingDraft = {
      externalItemId: null,
      title: 'Japan eSIM Day Pass 1GB/Day, 1-2 Days',
      description: 'Travel eSIM',
      tierNames: ['Data', 'Days'],
      variations: [
        { sellerSku: 'CKH-1', externalSkuId: null, tierValues: ['1GB/Day', '1 Day'], priceMyr: '9.90' },
        { sellerSku: 'CKH-2', externalSkuId: null, tierValues: ['1GB/Day', '2 Days'], priceMyr: '15.90' },
      ],
    };

    it('creates the item with a JSON payload and returns item_id and the sku_ids', async () => {
      reply('/product/create', ok({ item_id: 555, sku_list: [{ seller_sku: 'CKH-2', shop_sku: 'x', sku_id: 902 }, { seller_sku: 'CKH-1', shop_sku: 'y', sku_id: '901' }] }));

      expect(await channel().publish(listing)).toEqual({
        externalItemId: '555',
        skus: [
          { sellerSku: 'CKH-1', externalSkuId: '901' },
          { sellerSku: 'CKH-2', externalSkuId: '902' },
        ],
      });
      const [call] = callsTo('/product/create');
      expect(call).toMatchObject({ method: 'POST', isSigned: true });
      expect(payloadOf(call).Skus.Sku.map((s: { SellerSku: string; saleProp: object }) => [s.SellerSku, s.saleProp])).toEqual([
        ['CKH-1', { Data: '1GB/Day', Days: '1 Day' }],
        ['CKH-2', { Data: '1GB/Day', Days: '2 Days' }],
      ]);
    });

    it('refuses a listing over the limits without calling Lazada', async () => {
      const tooLong = { ...listing, tierNames: ['Data allowance!!', 'Days'] };

      await expect(channel().publish(tooLong)).rejects.toMatchObject({ retryable: false, code: 'LISTING_LIMITS' });
      expect(calls).toEqual([]);
    });

    it('turns a create whose outcome is unknown into a permanent error, since the item may exist', async () => {
      reply('/product/create', { status: 502, body: 'bad gateway' }, { body: '<html>oops</html>' });

      await expect(channel().publish(listing)).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/may exist: check Lazada for SellerSku CKH-1/) });
      await expect(channel().publish(listing)).rejects.toMatchObject({ retryable: false });
    });

    it('does not retry a create answered with an unexpected body, since the item may exist', async () => {
      reply('/product/create', ok({ item_id: 555 }));

      await expect(channel().publish(listing)).rejects.toMatchObject({ retryable: false });
    });

    it('does not retry a create answered with a Lazada-side error, since the item may exist', async () => {
      reply('/product/create', fail('901', 'ISP'));

      await expect(channel().publish(listing)).rejects.toMatchObject({ retryable: false });
    });

    it('keeps a create refused by a bare HTTP 429 retryable', async () => {
      reply('/product/create', { status: 429, body: '' });

      await expect(channel().publish(listing)).rejects.toMatchObject({ retryable: true });
    });

    it('keeps a rate-limited create retryable, since Lazada refused it before doing anything', async () => {
      reply('/product/create', fail('ApiCallLimit'));

      await expect(channel().publish(listing)).rejects.toMatchObject({ retryable: true, code: 'ApiCallLimit' });
    });

    it('fails permanently if Lazada does not return an id for every SKU', async () => {
      reply('/product/create', ok({ item_id: 555, sku_list: [{ seller_sku: 'CKH-1', sku_id: 901 }] }));

      await expect(channel().publish(listing)).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/no SKU CKH-2/) });
    });

    it('updates an item: keeps known SKU ids, removes dropped variations and reads ids of new ones', async () => {
      const updated: ListingDraft = {
        ...listing,
        externalItemId: '555',
        variations: [
          { ...listing.variations[1]!, externalSkuId: '902' },
          { sellerSku: 'CKH-3', externalSkuId: null, tierValues: ['1GB/Day', '3 Days'], priceMyr: '19.90' },
        ],
      };
      reply(
        '/product/item/get',
        ok({ item_id: 555, skus: [{ SkuId: 901, SellerSku: 'CKH-1' }, { SkuId: 902, SellerSku: 'CKH-2' }] }),
        ok({ item_id: 555, skus: [{ SkuId: 902, SellerSku: 'CKH-2' }, { SkuId: 903, SellerSku: 'CKH-3' }] }),
      );
      reply('/product/update', ok({}));
      reply('/product/sku/remove', ok({}));

      expect(await channel().publish(updated)).toEqual({
        externalItemId: '555',
        skus: [
          { sellerSku: 'CKH-2', externalSkuId: '902' },
          { sellerSku: 'CKH-3', externalSkuId: '903' },
        ],
      });
      expect(calls.map((c) => c.path)).toEqual(['/product/item/get', '/product/update', '/product/sku/remove', '/product/item/get']);
      expect(calls.every((c) => c.isSigned)).toBe(true);
      expect(callsTo('/product/item/get')[0]!.query.item_id).toBe('555');
      expect(payloadOf(callsTo('/product/update')[0]).Skus.Sku.map((s: { SkuId?: string }) => s.SkuId)).toEqual(['902', undefined]);
      expect(payloadOf(callsTo('/product/update')[0]).AssociatedSku).toBe('CKH-1');
      expect(payloadOf(callsTo('/product/sku/remove')[0])).toEqual({ ItemId: '555', Skus: { Sku: [{ SkuId: '901' }] } });
    });

    it('updates without removing or re-reading when the variations are unchanged', async () => {
      reply('/product/item/get', ok({ item_id: 555, skus: [{ SkuId: 901, SellerSku: 'CKH-1' }, { SkuId: 902, SellerSku: 'CKH-2' }] }));
      reply('/product/update', ok({}));

      await channel().publish({ ...listing, externalItemId: '555' });

      expect(calls.map((c) => c.path)).toEqual(['/product/item/get', '/product/update']);
    });

    it('updates prices in calls of at most 20 SKUs', async () => {
      const prices = Array.from({ length: 41 }, (_, i) => ({ externalSkuId: `${i}`, sellerSku: `S${i}`, priceMyr: '9.90' }));
      reply('/product/price_quantity/update', ok({}), ok({}), ok({}));

      await channel().updatePrices('555', prices);

      expect(callsTo('/product/price_quantity/update').map((c) => payloadOf(c).Skus.Sku.length)).toEqual([20, 20, 1]);
    });

    it('refuses an invalid price without calling Lazada', async () => {
      const prices = [{ externalSkuId: '1', sellerSku: 'S1', priceMyr: '9.90' }, { externalSkuId: '2', sellerSku: 'S2', priceMyr: '-1' }];

      await expect(channel().updatePrices('555', prices)).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/S2 "-1"/) });
      expect(calls).toEqual([]);
    });

    it('makes no call for an empty price update', async () => {
      await channel().updatePrices('555', []);
      expect(calls).toEqual([]);
    });
  });

  describe('OrderFeed', () => {
    it('verifies a push signed with the app key and secret, and parses it into an ADR 0007 key', () => {
      const rawBody = Buffer.from(JSON.stringify({
        seller_id: '2002',
        message_type: 0,
        data: { order_status: 'pending', trade_order_id: '300', trade_order_line_id: '1', status_update_time: 1700000000 },
        timestamp: 1700000001,
        site: 'lazada_my',
      }));
      const authorization = signLazadaPush(rawBody, APP_KEY, APP_SECRET);
      const feed = channel();

      expect(feed.verifyPush(rawBody, { authorization })).toBe(true);
      expect(feed.verifyPush(rawBody, { authorization: authorization.toUpperCase() })).toBe(true);
      expect(feed.verifyPush(rawBody, {})).toBe(false);
      expect(feed.parsePush(rawBody)).toEqual({ kind: 'ORDER', externalId: '300', dedupeKey: '0:1:pending:1700000000' });
    });

    it('fetches the order and its items and groups units into lines', async () => {
      reply('/order/get', ok({ order_id: 300, created_at: '2026-12-01 10:00:00 +0800', statuses: ['pending'] }));
      const unit = (id: number) => ({ order_item_id: id, status: 'pending', sku: 'CKH-1', sku_id: '901', item_price: '19.90', paid_price: '19.90', currency: 'MYR' });
      reply('/order/items/get', ok([unit(1), unit(2)]));

      expect(await channel().fetchOrder('300')).toEqual({
        externalOrderId: '300',
        rawStatus: 'pending',
        state: 'READY',
        placedAt: new Date('2026-12-01T02:00:00Z'),
        lines: [{ sellerSku: 'CKH-1', externalSkuId: '901', quantity: 2, unitPriceMyr: '19.90', externalLineIds: ['1', '2'] }],
      });
      expect(calls.map((c) => [c.method, c.path, c.query.order_id, c.isSigned])).toEqual(
        expect.arrayContaining([['GET', '/order/get', '300', true], ['GET', '/order/items/get', '300', true]]),
      );
    });

    it('treats an order reply of the wrong shape as retryable', async () => {
      reply('/order/get', ok({ order_id: 300 }));
      reply('/order/items/get', ok([]));

      await expect(channel().fetchOrder('300')).rejects.toMatchObject({ retryable: true, message: expect.stringMatching(/unexpected response/) });
    });

    describe('listUpdatedOrders', () => {
      const since = new Date('2026-12-13T09:00:00.250Z');
      const until = new Date('2026-12-13T10:00:00.750Z');
      const page = (from: number, count: number) => ok({ count, orders: Array.from({ length: count }, (_, i) => ({ order_id: from + i })) });

      it('pages through /orders/get 100 at a time over the update window', async () => {
        reply('/orders/get', page(1, 100), page(101, 3));

        const ids = await channel().listUpdatedOrders(since, until);

        expect(ids).toEqual(Array.from({ length: 103 }, (_, i) => String(i + 1)));
        const queries = callsTo('/orders/get').map((c) => c.query);
        expect(queries.map((q) => q.offset)).toEqual(['0', '100']);
        expect(queries[0]).toMatchObject({
          update_after: '2026-12-13T09:00:00+00:00',
          update_before: '2026-12-13T10:00:00+00:00',
          sort_by: 'updated_at',
          sort_direction: 'ASC',
          limit: '100',
        });
        expect(callsTo('/orders/get').every((c) => c.isSigned)).toBe(true);
      });

      it('splits the window in two when the offset limit would be passed, and returns the halves without repeats', async () => {
        const fullPages = Array.from({ length: 51 }, (_, p) => page(p * 100 + 1, 100));
        reply('/orders/get', ...fullPages, page(1, 2), page(2, 2));

        const ids = await channel().listUpdatedOrders(since, until);

        // The halves cover the whole window; order 2 sits on the shared midpoint.
        expect(ids).toEqual(['1', '2', '3']);
        const queries = callsTo('/orders/get').map((c) => c.query);
        expect(queries.slice(0, 51).map((q) => q.offset).at(-1)).toBe('5000');
        expect(queries.slice(51).map((q) => [q.update_after, q.update_before, q.offset])).toEqual([
          ['2026-12-13T09:00:00+00:00', '2026-12-13T09:30:00+00:00', '0'],
          ['2026-12-13T09:30:00+00:00', '2026-12-13T10:00:00+00:00', '0'],
        ]);
      });

      it('returns nothing for a quiet window and refuses one that ends before it starts', async () => {
        reply('/orders/get', ok({ count: 0, orders: [] }));
        expect(await channel().listUpdatedOrders(since, until)).toEqual([]);

        await expect(channel().listUpdatedOrders(until, since)).rejects.toMatchObject({ retryable: false });
        expect(calls).toHaveLength(1);
      });
    });

    it('marks lines delivered through /order/digital/delivered with numeric ids', async () => {
      const item = (id: string) => ({ order_item_id: id, item_err_code: '0', msg: '', retry: 'false' });
      reply('/order/digital/delivered', { body: { code: '0', result: { success: 'true', data: { orders: [{ order_id: '300', order_item_list: [item('1'), item('2')] }] } } } });

      await channel().markDelivered('300', ['1', '2']);

      const [call] = callsTo('/order/digital/delivered');
      expect(call).toMatchObject({ method: 'POST', isSigned: true });
      expect(call!.body.digitalDeliveryReq).toBe('{"orders":[{"order_id":300,"order_item_list":[1,2]}]}');
    });

    it('accepts item results whose codes come as numbers', async () => {
      reply('/order/digital/delivered', { body: { code: 0, result: { success: true, data: { orders: [{ order_id: 300, order_item_list: [{ order_item_id: 1, item_err_code: 0, retry: false }] }] } } } });

      await expect(channel().markDelivered('300', ['1'])).resolves.toBeUndefined();
    });

    it('fails when an item was not delivered, retryable only if Lazada says so', async () => {
      const result = (retry: string) => ({
        body: { code: '0', result: { success: 'true', data: { orders: [{ order_id: '300', order_item_list: [{ order_item_id: '1', item_err_code: '700020', msg: 'not digital', retry }] }] } } },
      });
      reply('/order/digital/delivered', result('false'), result('true'));
      reply('/order/items/get', ok([]));

      await expect(channel().markDelivered('300', ['1'])).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/1: 700020 not digital/) });
      await expect(channel().markDelivered('300', ['1'])).rejects.toMatchObject({ retryable: true });
    });

    it('counts a refusal for items Lazada already shows as delivered as success', async () => {
      const item = (id: string, status: string) => ({ order_item_id: id, sku: 'P-1', item_price: '10.00', status, currency: 'MYR' });
      const refusal = { body: { code: '0', result: { success: false, errorCode: '700099', errorMsg: 'refused' } } };
      reply('/order/digital/delivered', refusal, refusal);
      reply('/order/items/get', ok([item('1', 'delivered'), item('2', 'confirmed')]), ok([item('1', 'delivered'), item('2', 'pending')]));

      await expect(channel().markDelivered('300', ['1', '2'])).resolves.toBeUndefined();
      await expect(channel().markDelivered('300', ['1', '2'])).rejects.toMatchObject({ code: '700099' });
    });

    it('stays retryable when the delivered check after a refusal cannot be answered', async () => {
      reply('/order/digital/delivered', { body: { code: '0', result: { success: false, errorCode: '700099', errorMsg: 'refused' } } });
      reply('/order/items/get', { status: 503, body: {} });

      await expect(channel().markDelivered('300', ['1'])).rejects.toMatchObject({ retryable: true });
    });

    it('fails permanently when Lazada refuses the whole request', async () => {
      reply('/order/digital/delivered', { body: { code: '0', result: { success: false, errorCode: '700019', errorMsg: "order can't be null" } } });
      reply('/order/items/get', ok([]));

      await expect(channel().markDelivered('300', ['1'])).rejects.toMatchObject({ retryable: false, code: '700019' });
    });

    it('refuses non-numeric ids without calling Lazada', async () => {
      await expect(channel().markDelivered('300', ['1,2'])).rejects.toMatchObject({ retryable: false });
      expect(calls).toEqual([]);
    });
  });

  describe('SettlementFeed', () => {
    it("maps the order's finance transactions over a window under 180 days", async () => {
      reply('/finance/transaction/details/get', ok([
        { order_no: '300', fee_type: '13', fee_name: 'Item Price Credit', amount: '39.80', paid_status: 'Not paid' },
        { order_no: '300', fee_type: '16', fee_name: 'Commission', amount: '-3.18', paid_status: 'Not paid' },
      ]));

      expect(await channel().fetchSettlement('300')).toEqual([
        { kind: 'CHANNEL_INCOME', amountMyr: '39.80', label: 'Item Price Credit', isFinal: false },
        { kind: 'FEE', amountMyr: '-3.18', label: 'Commission', isFinal: false },
      ]);
      const { query } = callsTo('/finance/transaction/details/get')[0]!;
      expect(query).toMatchObject({ trade_order_id: '300', offset: '0', limit: '500' });
      const days = (Date.parse(query.end_time!) - Date.parse(query.start_time!)) / 86_400_000;
      expect(days).toBe(179);
    });

    it('pages through more than 500 transactions', async () => {
      const page = (n: number) => ok(Array.from({ length: n }, () => ({ fee_type: '3', fee_name: 'Payment Fee', amount: '-0.01', paid_status: 'Paid' })));
      reply('/finance/transaction/details/get', page(500), page(2));

      expect(await channel().fetchSettlement('300')).toHaveLength(502);
      expect(callsTo('/finance/transaction/details/get').map((c) => c.query.offset)).toEqual(['0', '500']);
    });

    it('stops instead of looping if Lazada keeps sending full pages', async () => {
      const full = ok(Array.from({ length: 500 }, () => ({ fee_type: '3', fee_name: 'Payment Fee', amount: '-0.01', paid_status: 'Paid' })));
      reply('/finance/transaction/details/get', ...Array.from({ length: 10 }, () => full));

      await expect(channel().fetchSettlement('300')).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/over 5000/) });
      expect(callsTo('/finance/transaction/details/get')).toHaveLength(10);
    });

    it('returns nothing before Lazada has any transactions', async () => {
      reply('/finance/transaction/details/get', ok([]));
      expect(await channel().fetchSettlement('300')).toEqual([]);
    });
  });

  describe('ReturnFeed', () => {
    it('reads the reverse order detail, converting cents to MYR', async () => {
      const line = (id: string) => ({
        reverse_order_line_id: `R${id}`,
        trade_order_line_id: id,
        reverse_status: 'REFUND_SUCCESS',
        seller_sku_id: 'CKH-1',
        platform_sku_id: '901',
        refund_amount: '1990',
        item_unit_price: '1990',
      });
      reply('/order/reverse/return/detail/list', ok({ reverse_order_id: '700', trade_order_id: '300', request_type: 'ONLY_REFUND', reverseOrderLineDTOList: [line('1'), line('2')] }));

      expect(await channel().fetchReturn('700')).toEqual({
        externalReturnId: '700',
        externalOrderId: '300',
        rawStatus: 'REFUND_SUCCESS',
        state: 'APPROVED',
        buyerRefundMyr: '39.80',
        lines: [{ sellerSku: 'CKH-1', externalSkuId: '901', quantity: 2, refundMyr: '39.80', externalLineIds: ['1', '2'] }],
      });
      expect(calls[0]).toMatchObject({ method: 'GET', isSigned: true, query: { reverse_order_id: '700' } });
    });
  });
});
