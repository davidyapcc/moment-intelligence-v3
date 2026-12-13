import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ENV } from '../../config/env.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { CHANNEL_REGISTRY, type ChannelAdapters, type ChannelRegistry, type ListingDraft } from '../channel-adapters.js';
import { ChannelsModule } from '../channels.module.js';
import { LazadaChannel } from '../lazada/lazada-channel.js';
import { LISTING_DEFAULTS } from '../listing-defaults.js';
import { shopeeAdapters } from './shopee-adapters.js';
import { ShopeeClient, ShopeeError } from './shopee-client.js';
import { ShopeeFeeds } from './shopee-feeds.js';
import { ShopeeListingPublisher } from './shopee-listings.js';
import { signRequest } from './shopee-signing.js';

const PARTNER_ID = '2001887';
const PARTNER_KEY = 'partner-key';
const SHOP_ID = '14701711';
const CALLBACK_URL = 'https://api.example.com/webhooks/shopee';

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  /** Parsed JSON, or the raw text of a multipart body. */
  body: unknown;
}

interface Reply {
  status?: number;
  body: unknown;
  delayMs?: number;
}

const ok = (response?: unknown): Reply => ({ body: { request_id: 'r', error: '', message: '', ...(response !== undefined && { response }) } });
const fail = (error: string, status = 200): Reply => ({ status, body: { request_id: 'r', error, message: `${error} happened` } });

interface Credential {
  id: number;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
}

/** Just enough of PrismaClient for withShopToken and authorizeShop, so these tests need no database. */
function fakePrisma(credential: Credential): { prisma: PrismaClient; saved: unknown[] } {
  const saved: unknown[] = [];
  const update = async ({ data }: { data: Partial<Credential> }): Promise<void> => {
    saved.push(data);
    Object.assign(credential, data);
  };
  const channelCredential = {
    findUnique: async () => credential,
    update,
    upsert: async (args: unknown) => saved.push(args),
  };
  const prisma = {
    channelCredential,
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({ $queryRaw: async () => [credential], channelCredential }),
  };
  return { prisma: prisma as unknown as PrismaClient, saved };
}

/** A fake Shopee over real HTTP: each path answers from its own queue of replies. */
describe('Shopee over HTTP', () => {
  let server: Server;
  let baseUrl: string;
  let calls: Call[];
  let replies: Map<string, Reply[]>;
  let credential: Credential;
  let saved: unknown[];
  let client: ShopeeClient;
  let adapters: ChannelAdapters;

  const reply = (path: string, ...queued: Reply[]): void => {
    replies.set(path, [...(replies.get(path) ?? []), ...queued]);
  };
  const callsTo = (path: string): Call[] => calls.filter((call) => call.path === path);
  const bodyOf = (path: string, index = 0): unknown => callsTo(path)[index].body;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString('latin1')));
      req.on('end', () => {
        const url = new URL(req.url ?? '', 'http://localhost');
        const isJson = req.headers['content-type']?.startsWith('application/json');
        calls.push({ method: req.method ?? '', path: url.pathname, query: url.searchParams, body: isJson ? JSON.parse(raw) : raw });
        const next = replies.get(url.pathname)?.shift() ?? { status: 404, body: 'not found' };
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
    credential = { id: 1, accessToken: 'access-1', refreshToken: 'refresh-1', accessTokenExpiresAt: new Date(Date.now() + 3_600_000) };
    const fake = fakePrisma(credential);
    saved = fake.saved;
    const config = { baseUrl: `${baseUrl}/`, partnerId: PARTNER_ID, partnerKey: PARTNER_KEY, shopId: SHOP_ID };
    client = new ShopeeClient(config, fake.prisma, 200);
    const env = {
      SHOPEE_PARTNER_ID: PARTNER_ID,
      SHOPEE_PARTNER_KEY: PARTNER_KEY,
      SHOPEE_BASE_URL: baseUrl,
      SHOPEE_SHOP_ID: SHOP_ID,
      SHOPEE_PUSH_CALLBACK_URL: CALLBACK_URL,
    };
    adapters = { ...shopeeAdapters(env, fake.prisma, LISTING_DEFAULTS.SHOPEE), listings: new ShopeeListingPublisher(client, LISTING_DEFAULTS.SHOPEE, 0) };
  });

  describe('client', () => {
    it('signs a shop call with the access token and shop id in the query', async () => {
      reply('/api/v2/x', ok({ a: 1 }));

      expect(await client.shopCall('/api/v2/x', { method: 'GET', query: { order_sn: 'SN1' } })).toEqual({ a: 1 });

      const { query, method } = calls[0];
      const timestamp = Number(query.get('timestamp'));
      expect(method).toBe('GET');
      expect(Math.abs(timestamp - Date.now() / 1000)).toBeLessThan(5);
      expect(Object.fromEntries(query)).toEqual({
        partner_id: PARTNER_ID,
        timestamp: String(timestamp),
        access_token: 'access-1',
        shop_id: SHOP_ID,
        sign: signRequest(PARTNER_KEY, PARTNER_ID, '/api/v2/x', timestamp, { accessToken: 'access-1', shopId: SHOP_ID }),
        order_sn: 'SN1',
      });
    });

    it.each([
      ['error_rate_limit', fail('error_rate_limit'), true],
      ['error_limit (daily quota)', fail('error_limit'), true],
      ['HTTP 429', { status: 429, body: '' }, true],
      ['HTTP 503', { status: 503, body: 'busy' }, true],
      ['an error in a 5xx', fail('error_server', 500), true],
      ['error_param', fail('error_param'), false],
      ['error_auth on HTTP 403', fail('error_auth', 403), false],
      ['invalid_acceess_token', fail('invalid_acceess_token'), false],
      ['HTTP 404 without an envelope', { status: 404, body: 'not found' }, false],
      ['a body that is not JSON', { body: 'oops' }, false],
    ])('maps %s to retryable = %s', async (_, response, retryable) => {
      reply('/api/v2/x', response as Reply);

      const error = await client.shopCall('/api/v2/x', { method: 'GET' }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ShopeeError);
      expect((error as ShopeeError).retryable).toBe(retryable);
    });

    it('keeps Shopee\'s error string and message', async () => {
      reply('/api/v2/x', fail('error_param'));
      await expect(client.shopCall('/api/v2/x', { method: 'GET' })).rejects.toMatchObject({
        code: 'error_param',
        message: expect.stringMatching(/error_param error_param happened/),
      });
    });

    it('treats a timeout as retryable', async () => {
      reply('/api/v2/x', { ...ok({}), delayMs: 500 });
      await expect(client.shopCall('/api/v2/x', { method: 'GET' })).rejects.toMatchObject({ retryable: true });
    });
  });

  describe('tokens', () => {
    it('refreshes an expiring token with a public signature, stores the new single-use refresh token, then calls', async () => {
      credential.accessTokenExpiresAt = new Date(Date.now() + 60_000);
      reply('/api/v2/auth/access_token/get', { body: { request_id: 'r', error: '', access_token: 'access-2', refresh_token: 'refresh-2', expire_in: 14400 } });
      reply('/api/v2/x', ok({}));

      await client.shopCall('/api/v2/x', { method: 'GET' });

      const [refresh, call] = calls;
      expect(refresh.method).toBe('POST');
      expect(refresh.body).toEqual({ refresh_token: 'refresh-1', partner_id: 2001887, shop_id: 14701711 });
      expect(refresh.query.has('access_token')).toBe(false);
      expect(refresh.query.get('sign')).toBe(
        signRequest(PARTNER_KEY, PARTNER_ID, '/api/v2/auth/access_token/get', Number(refresh.query.get('timestamp'))),
      );
      expect(saved).toEqual([{ accessToken: 'access-2', refreshToken: 'refresh-2', accessTokenExpiresAt: expect.any(Date) }]);
      expect(credential.accessTokenExpiresAt.getTime() - Date.now()).toBeGreaterThan(14_000_000);
      expect(call.query.get('access_token')).toBe('access-2');
    });

    it('does not call with a stale token when the refresh fails', async () => {
      credential.accessTokenExpiresAt = new Date(Date.now() - 1);
      reply('/api/v2/auth/access_token/get', fail('error_auth', 403));

      await expect(client.shopCall('/api/v2/x', { method: 'GET' })).rejects.toMatchObject({ retryable: false, code: 'error_auth' });
      expect(callsTo('/api/v2/x')).toEqual([]);
      expect(saved).toEqual([]);
    });

    it('stores the first tokens of a newly authorized shop from the redirect code', async () => {
      reply('/api/v2/auth/token/get', { body: { error: '', access_token: 'a', refresh_token: 'r', expire_in: 14400, shop_id_list: [] } });

      await client.authorizeShop('code-1');

      expect(bodyOf('/api/v2/auth/token/get')).toEqual({ code: 'code-1', partner_id: 2001887, shop_id: 14701711 });
      expect(saved).toEqual([
        {
          where: { channel_shopId: { channel: 'SHOPEE', shopId: SHOP_ID } },
          create: { channel: 'SHOPEE', shopId: SHOP_ID, accessToken: 'a', refreshToken: 'r', accessTokenExpiresAt: expect.any(Date) },
          update: { accessToken: 'a', refreshToken: 'r', accessTokenExpiresAt: expect.any(Date) },
        },
      ]);
    });
  });

  describe('listings', () => {
    const draft: ListingDraft = {
      externalItemId: null,
      title: 'Japan eSIM Day Pass 1-2GB/Day, 1-3 Days',
      description: 'Travel eSIM for Japan.',
      tierNames: ['Data', 'Days'],
      variations: [
        { sellerSku: 'JP-1GB-1D', externalSkuId: null, tierValues: ['1GB/Day', '1 Day'], priceMyr: '10.00' },
        { sellerSku: 'JP-1GB-3D', externalSkuId: null, tierValues: ['1GB/Day', '3 Days'], priceMyr: '25.50' },
        { sellerSku: 'JP-2GB-1D', externalSkuId: null, tierValues: ['2GB/Day', '1 Day'], priceMyr: '15.00' },
        { sellerSku: 'JP-2GB-3D', externalSkuId: null, tierValues: ['2GB/Day', '3 Days'], priceMyr: '30.00' },
      ],
    };
    const modelList = (models: [number, string, number[]][], tiers = 2): Reply =>
      ok({
        standardise_tier_variation: Array.from({ length: tiers }, () => ({})),
        model: models.map(([model_id, model_sku, tier_index]) => ({ model_id, model_sku, tier_index })),
      });

    it('does not retry an add_item whose outcome is unknown, since the item may exist', async () => {
      reply('/api/v2/media_space/upload_image', ok({ image_info: { image_id: 'img-1' } }));
      reply('/api/v2/product/add_item', { status: 502, body: 'bad gateway' });

      await expect(adapters.listings.publish(draft)).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/may exist/) });
    });

    it('keeps a create retryable when only the token refresh failed, since nothing was sent', async () => {
      credential.accessTokenExpiresAt = new Date(Date.now() - 1);
      reply('/api/v2/media_space/upload_image', ok({ image_info: { image_id: 'img-1' } }));
      reply('/api/v2/auth/access_token/get', { status: 502, body: 'bad gateway' });

      await expect(adapters.listings.publish(draft)).rejects.toMatchObject({ retryable: true });
      expect(callsTo('/api/v2/product/add_item')).toEqual([]);
    });

    it.each([
      ['error_rate_limit', fail('error_rate_limit')],
      ['HTTP 429', { status: 429, body: '' }],
    ])('keeps a create refused by %s retryable', async (_, refusal) => {
      reply('/api/v2/media_space/upload_image', ok({ image_info: { image_id: 'img-1' } }));
      reply('/api/v2/product/add_item', refusal);

      await expect(adapters.listings.publish(draft)).rejects.toMatchObject({ retryable: true });
    });

    it('uploads the image once, creates the item and its variations, and returns the model ids', async () => {
      reply('/api/v2/media_space/upload_image', ok({ image_info: { image_id: 'img-1' } }));
      reply('/api/v2/product/add_item', ok({ item_id: 800 }), ok({ item_id: 801 }));
      reply('/api/v2/product/init_tier_variation', ok({}), ok({}));
      const models = modelList([
        [11, 'JP-1GB-1D', [0, 0]],
        [12, 'JP-1GB-3D', [0, 1]],
        [13, 'JP-2GB-1D', [1, 0]],
        [14, 'JP-2GB-3D', [1, 1]],
      ]);
      reply('/api/v2/product/get_model_list', models, models);

      const published = await adapters.listings.publish(draft);
      await adapters.listings.publish(draft);

      expect(published).toEqual({
        externalItemId: '800',
        skus: [
          { sellerSku: 'JP-1GB-1D', externalSkuId: '11' },
          { sellerSku: 'JP-1GB-3D', externalSkuId: '12' },
          { sellerSku: 'JP-2GB-1D', externalSkuId: '13' },
          { sellerSku: 'JP-2GB-3D', externalSkuId: '14' },
        ],
      });
      const [upload] = callsTo('/api/v2/media_space/upload_image');
      expect(callsTo('/api/v2/media_space/upload_image')).toHaveLength(1);
      expect(upload.query.has('access_token')).toBe(false);
      expect(upload.body).toMatch(/name="image"; filename="shopee-listing.png"[\s\S]*Content-Type: image\/png[\s\S]*name="scene"\s+normal/);
      expect(bodyOf('/api/v2/product/add_item')).toEqual({
        item_name: draft.title,
        description: draft.description,
        original_price: 10,
        weight: 0.01,
        dimension: { package_length: 10, package_width: 10, package_height: 1 },
        category_id: LISTING_DEFAULTS.SHOPEE.categoryId,
        logistic_info: [{ logistic_id: LISTING_DEFAULTS.SHOPEE.logisticId, enabled: true }],
        image: { image_id_list: ['img-1'] },
        item_status: 'NORMAL',
        brand: { brand_id: 0, original_brand_name: 'No Brand' },
      });
      const option = (name: string): object => ({ variation_option_id: 0, variation_option_name: name });
      expect(bodyOf('/api/v2/product/init_tier_variation')).toEqual({
        item_id: 800,
        standardise_tier_variation: [
          { variation_id: 0, variation_name: 'Data', variation_option_list: [option('1GB/Day'), option('2GB/Day')] },
          { variation_id: 0, variation_name: 'Days', variation_option_list: [option('1 Day'), option('3 Days')] },
        ],
        model: [
          { tier_index: [0, 0], original_price: 10, model_sku: 'JP-1GB-1D', seller_stock: [{ stock: 999 }] },
          { tier_index: [0, 1], original_price: 25.5, model_sku: 'JP-1GB-3D', seller_stock: [{ stock: 999 }] },
          { tier_index: [1, 0], original_price: 15, model_sku: 'JP-2GB-1D', seller_stock: [{ stock: 999 }] },
          { tier_index: [1, 1], original_price: 30, model_sku: 'JP-2GB-3D', seller_stock: [{ stock: 999 }] },
        ],
      });
      expect(callsTo('/api/v2/product/get_model_list')[0].query.get('item_id')).toBe('800');
    });

    it('refuses a listing over Shopee\'s limits before calling the API', async () => {
      const tooWide = { ...draft, variations: [draft.variations[0], { ...draft.variations[1], priceMyr: '70.01' }] };

      await expect(adapters.listings.publish(tooWide)).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/7×/) });
      expect(calls).toEqual([]);
    });

    it.each([
      ['its variations fail', 'init_tier_variation'],
      ['reading its model ids fails', 'get_model_list'],
    ])('names the created item, permanently, when %s, so a retry cannot create a second one', async (_, failing) => {
      reply('/api/v2/media_space/upload_image', ok({ image_info: { image_id: 'img-1' } }));
      reply('/api/v2/product/add_item', ok({ item_id: 800 }));
      reply('/api/v2/product/init_tier_variation', ok({}));
      replies.set(`/api/v2/product/${failing}`, [fail('error_rate_limit')]);

      await expect(adapters.listings.publish(draft)).rejects.toMatchObject({
        retryable: false,
        code: 'error_rate_limit',
        externalItemId: '800',
        message: expect.stringMatching(/item 800 was created but not finished; store externalItemId 800/),
      });
    });

    it('finishes an item a failed create left without variations', async () => {
      reply(
        '/api/v2/product/get_model_list',
        modelList([], 0),
        modelList([
          [11, 'JP-1GB-1D', [0, 0]],
          [12, 'JP-1GB-3D', [0, 1]],
          [13, 'JP-2GB-1D', [1, 0]],
          [14, 'JP-2GB-3D', [1, 1]],
        ]),
      );
      reply('/api/v2/product/init_tier_variation', ok({}));

      const published = await adapters.listings.publish({ ...draft, externalItemId: '800' });

      expect(published.skus.map((sku) => sku.externalSkuId)).toEqual(['11', '12', '13', '14']);
      expect(bodyOf('/api/v2/product/init_tier_variation')).toMatchObject({ item_id: 800, model: expect.any(Array) });
      expect(callsTo('/api/v2/product/add_item')).toEqual([]);
      expect(callsTo('/api/v2/product/update_tier_variation')).toEqual([]);
    });

    it('updates an item: deletes dropped models, re-indexes kept ones, adds new ones and sets kept prices', async () => {
      reply(
        '/api/v2/product/get_model_list',
        modelList([
          [11, 'JP-1GB-1D', [0, 0]],
          [14, 'JP-1GB-7D', [0, 1]],
          [12, 'JP-1GB-3D', [0, 2]],
        ]),
        modelList([
          [11, 'JP-1GB-1D', [0, 0]],
          [12, 'JP-1GB-3D', [0, 1]],
          [15, 'JP-2GB-1D', [1, 0]],
          [16, 'JP-2GB-3D', [1, 1]],
        ]),
      );
      reply('/api/v2/product/delete_model', ok());
      reply('/api/v2/product/update_tier_variation', ok());
      reply('/api/v2/product/add_model', ok({ model: [] }));
      reply('/api/v2/product/update_price', ok({ success_list: [], failure_list: [] }));

      const published = await adapters.listings.publish({ ...draft, externalItemId: '800' });

      expect(published.skus.map((sku) => sku.externalSkuId)).toEqual(['11', '12', '15', '16']);
      expect(calls.map((call) => call.path.replace('/api/v2/product/', ''))).toEqual([
        'get_model_list',
        'delete_model',
        'update_tier_variation',
        // Kept prices before new models, so no step meets a stale price past 7x.
        'update_price',
        'add_model',
        'get_model_list',
      ]);
      expect(bodyOf('/api/v2/product/delete_model')).toEqual({ item_id: 800, model_id: 14 });
      expect(bodyOf('/api/v2/product/update_tier_variation')).toMatchObject({
        item_id: 800,
        model_list: [
          { model_id: 11, tier_index: [0, 0] },
          { model_id: 12, tier_index: [0, 1] },
        ],
      });
      expect(bodyOf('/api/v2/product/add_model')).toEqual({
        item_id: 800,
        model_list: [
          { tier_index: [1, 0], original_price: 15, model_sku: 'JP-2GB-1D', seller_stock: [{ stock: 999 }] },
          { tier_index: [1, 1], original_price: 30, model_sku: 'JP-2GB-3D', seller_stock: [{ stock: 999 }] },
        ],
      });
      expect(bodyOf('/api/v2/product/update_price')).toEqual({
        item_id: 800,
        price_list: [
          { model_id: 11, original_price: 10 },
          { model_id: 12, original_price: 25.5 },
        ],
      });
    });

    it('refuses to change the number of tiers of a published item', async () => {
      reply('/api/v2/product/get_model_list', modelList([[11, 'JP-1GB-1D', [0]]], 1));

      await expect(adapters.listings.publish({ ...draft, externalItemId: '800' })).rejects.toMatchObject({
        message: expect.stringMatching(/number of tiers cannot change/),
      });
    });

    it('sends prices 50 models per call, one item per call', async () => {
      const prices = Array.from({ length: 120 }, (_, i) => ({ externalSkuId: String(i + 1), sellerSku: `S${i}`, priceMyr: '9.90' }));
      reply('/api/v2/product/update_price', ...Array.from({ length: 3 }, () => ok({ success_list: [], failure_list: [] })));

      await adapters.listings.updatePrices('800', prices);

      const batches = callsTo('/api/v2/product/update_price').map((call) => call.body as { item_id: number; price_list: unknown[] });
      expect(batches.map((batch) => [batch.item_id, batch.price_list.length])).toEqual([
        [800, 50],
        [800, 50],
        [800, 20],
      ]);
      expect(batches[2].price_list[19]).toEqual({ model_id: 120, original_price: 9.9 });
    });

    it('fails permanently when Shopee refuses a price', async () => {
      reply('/api/v2/product/update_price', ok({ success_list: [], failure_list: [{ model_id: 1, failed_reason: 'price too low' }] }));

      await expect(
        adapters.listings.updatePrices('800', [{ externalSkuId: '1', sellerSku: 'S', priceMyr: '0.01' }]),
      ).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/model 1: price too low/) });
    });
  });

  describe('orders', () => {
    const item = (overrides: object = {}): object => ({
      item_id: 800,
      item_sku: '',
      model_id: 11,
      model_sku: 'JP-1GB-1D',
      model_quantity_purchased: 2,
      model_original_price: 12,
      model_discounted_price: 10,
      order_item_id: 900,
      ...overrides,
    });
    const order = (status: string, items = [item()]): Reply =>
      ok({ order_list: [{ order_sn: 'SN1', order_status: status, create_time: 1765600000, item_list: items }] });

    it('verifies a push over the configured callback URL and parses it to its dedupe key', () => {
      const rawBody = Buffer.from('{"code":3,"shop_id":14701711,"timestamp":1,"data":{"ordersn":"SN1","status":"READY_TO_SHIP","update_time":5}}');
      const authorization = createHmac('sha256', PARTNER_KEY).update(`${CALLBACK_URL}|${rawBody.toString()}`).digest('hex');

      expect(adapters.orders.verifyPush(rawBody, { authorization })).toBe(true);
      expect(adapters.orders.verifyPush(rawBody, { authorization: authorization.replace(/^./, '0') })).toBe(false);
      expect(adapters.orders.parsePush(rawBody)).toEqual({ kind: 'ORDER', externalId: 'SN1', dedupeKey: '3:SN1:READY_TO_SHIP:5' });
    });

    it('fetches an order with its items and maps it', async () => {
      reply(
        '/api/v2/order/get_order_detail',
        order('READY_TO_SHIP', [item(), item({ model_id: 0, model_sku: '', item_sku: 'JP-SOLO', model_discounted_price: 0, line_item_id: 901 })]),
      );

      expect(await adapters.orders.fetchOrder('SN1')).toEqual({
        externalOrderId: 'SN1',
        rawStatus: 'READY_TO_SHIP',
        state: 'READY',
        placedAt: new Date(1765600000 * 1000),
        lines: [
          { sellerSku: 'JP-1GB-1D', externalSkuId: '11', quantity: 2, unitPriceMyr: '10.00', externalLineIds: ['900'] },
          { sellerSku: 'JP-SOLO', externalSkuId: null, quantity: 2, unitPriceMyr: '12.00', externalLineIds: ['901'] },
        ],
      });
      expect(Object.fromEntries(calls[0].query)).toMatchObject({
        order_sn_list: 'SN1',
        response_optional_fields: 'item_list',
        request_order_status_pending: 'true',
      });
    });

    it.each([
      ['UNPAID', 'AWAITING_PAYMENT'],
      ['PENDING', 'AWAITING_PAYMENT'],
      ['IN_CANCEL', 'AWAITING_PAYMENT'],
      ['PROCESSED', 'READY'],
      ['SHIPPED', 'READY'],
      ['TO_RETURN', 'READY'],
      ['CANCELLED', 'CANCELLED'],
      ['COMPLETED', 'COMPLETED'],
    ])('maps %s to %s', async (status, state) => {
      reply('/api/v2/order/get_order_detail', order(status));
      expect((await adapters.orders.fetchOrder('SN1')).state).toBe(state);
    });

    it('refuses a status it does not know rather than guessing', async () => {
      reply('/api/v2/order/get_order_detail', order('ON_THE_MOON'));
      await expect(adapters.orders.fetchOrder('SN1')).rejects.toMatchObject({ retryable: false });
    });

    it('lists orders updated in a range: 15-day windows, following next_cursor, each order once', async () => {
      const page = (sns: string[], next = ''): Reply =>
        ok({ order_list: sns.map((order_sn) => ({ order_sn })), more: next !== '', next_cursor: next });
      reply('/api/v2/order/get_order_list', page(['SN1', 'SN2'], 'c2'), page(['SN3']), page(['SN3', 'SN4']));
      const since = new Date('2026-11-01T00:00:00Z');
      const until = new Date('2026-11-21T00:00:00Z');

      expect(await (adapters.orders as ShopeeFeeds).listUpdatedOrders(since, until)).toEqual(['SN1', 'SN2', 'SN3', 'SN4']);

      const sent = callsTo('/api/v2/order/get_order_list').map((call) => Object.fromEntries(call.query));
      const from = since.getTime() / 1000;
      expect(sent.map((q) => [q.time_range_field, q.time_from, q.time_to, q.cursor, q.page_size])).toEqual([
        ['update_time', String(from), String(from + 15 * 86400), '', '100'],
        ['update_time', String(from), String(from + 15 * 86400), 'c2', '100'],
        ['update_time', String(from + 15 * 86400), String(until.getTime() / 1000), '', '100'],
      ]);
    });

    it('marks delivery as a no-op: Shopee has no virtual-goods API', async () => {
      await adapters.orders.markDelivered('SN1', ['900']);
      expect(calls).toEqual([]);
    });
  });

  describe('settlements', () => {
    const escrow = ok({
      order_sn: 'SN1',
      order_income: { escrow_amount: 84.7, commission_fee: 8.1, service_fee: 4.05, seller_transaction_fee: 0, buyer_total_amount: 100 },
    });
    // Placed 20 days ago: the escrow list is read in two 15-day windows.
    const placedAt = Math.floor(Date.now() / 1000) - 20 * 86400;
    const orderWith = (status: string): Reply =>
      ok({ order_list: [{ order_sn: 'SN1', order_status: status, create_time: placedAt, item_list: [] }] });

    it('books income before fees plus one FEE per fee, summing to escrow_amount; not final before completion', async () => {
      reply('/api/v2/payment/get_escrow_detail', escrow);
      reply('/api/v2/order/get_order_detail', orderWith('SHIPPED'));

      const entries = await adapters.settlements.fetchSettlement('SN1');

      expect(entries).toEqual([
        { kind: 'CHANNEL_INCOME', amountMyr: '96.85', label: 'Escrow amount before fees', isFinal: false },
        { kind: 'FEE', amountMyr: '-8.10', label: 'Commission fee', isFinal: false },
        { kind: 'FEE', amountMyr: '-4.05', label: 'Service fee', isFinal: false },
      ]);
      expect(entries.reduce((sum, entry) => sum + Math.round(Number(entry.amountMyr) * 100), 0)).toBe(8470);
      expect(callsTo('/api/v2/payment/get_escrow_detail')[0].query.get('order_sn')).toBe('SN1');
      expect(callsTo('/api/v2/payment/get_escrow_list')).toEqual([]);
    });

    it('is final once the payout appears in the escrow list, paging from when the order was placed', async () => {
      reply('/api/v2/payment/get_escrow_detail', escrow);
      reply('/api/v2/order/get_order_detail', orderWith('COMPLETED'));
      reply(
        '/api/v2/payment/get_escrow_list',
        ok({ escrow_list: [{ order_sn: 'SN0', payout_amount: 1, escrow_release_time: 1 }], more: true }),
        ok({ escrow_list: [{ order_sn: 'SN1', payout_amount: 84.7, escrow_release_time: 2 }], more: false }),
      );

      const entries = await adapters.settlements.fetchSettlement('SN1');

      expect(entries.every((entry) => entry.isFinal)).toBe(true);
      const pages = callsTo('/api/v2/payment/get_escrow_list').map((call) => Object.fromEntries(call.query));
      expect(pages.map((page) => [page.page_no, page.release_time_from, page.page_size])).toEqual([
        ['1', String(placedAt), '100'],
        ['2', String(placedAt), '100'],
      ]);
    });

    it('is not final when a completed order has no payout yet', async () => {
      reply('/api/v2/payment/get_escrow_detail', escrow);
      reply('/api/v2/order/get_order_detail', orderWith('COMPLETED'));
      reply('/api/v2/payment/get_escrow_list', ok({ escrow_list: [], more: false }), ok({ escrow_list: [], more: false }));

      expect((await adapters.settlements.fetchSettlement('SN1'))[0].isFinal).toBe(false);
      const windows = callsTo('/api/v2/payment/get_escrow_list').map((call) => [call.query.get('release_time_from'), call.query.get('release_time_to')]);
      expect(windows).toHaveLength(2);
      expect(windows[0]).toEqual([String(placedAt), String(placedAt + 15 * 86400)]);
      expect(windows[1][0]).toBe(String(placedAt + 15 * 86400));
    });

    it('books a negative escrow as income 0 plus a buyer refund, still summing to escrow_amount', async () => {
      reply(
        '/api/v2/payment/get_escrow_detail',
        ok({ order_sn: 'SN1', order_income: { escrow_amount: -15.5, commission_fee: 2, service_fee: -1 } }),
      );
      reply('/api/v2/order/get_order_detail', orderWith('SHIPPED'));

      expect(await adapters.settlements.fetchSettlement('SN1')).toEqual([
        { kind: 'CHANNEL_INCOME', amountMyr: '0.00', label: 'Escrow amount before fees', isFinal: false },
        { kind: 'FEE', amountMyr: '-2.00', label: 'Commission fee', isFinal: false },
        { kind: 'BUYER_REFUND', amountMyr: '-13.50', label: 'Escrow below zero after refunds and adjustments', isFinal: false },
      ]);
    });
  });

  describe('returns', () => {
    const returnItem = (overrides: object = {}): object => ({
      item_id: 800,
      model_id: 11,
      item_sku: '',
      variation_sku: 'JP-1GB-1D',
      amount: 2,
      item_price: 10,
      ...overrides,
    });
    const detail = (status: string, items: object[], refund = 30): Reply =>
      ok({ return_sn: 'R1', order_sn: 'SN1', status, refund_amount: refund, return_solution: 1, item: items });

    it('maps a return to per-line refunds, splitting the total by price x quantity', async () => {
      reply('/api/v2/returns/get_return_detail', detail('ACCEPTED', [returnItem(), returnItem({ model_id: 12, variation_sku: 'JP-1GB-3D', amount: 1 })], 29.99));

      expect(await adapters.returns.fetchReturn('R1')).toEqual({
        externalReturnId: 'R1',
        externalOrderId: 'SN1',
        rawStatus: 'ACCEPTED',
        state: 'APPROVED',
        buyerRefundMyr: '29.99',
        lines: [
          { sellerSku: 'JP-1GB-1D', externalSkuId: '11', quantity: 2, refundMyr: '19.99', externalLineIds: [] },
          { sellerSku: 'JP-1GB-3D', externalSkuId: '12', quantity: 1, refundMyr: '10.00', externalLineIds: [] },
        ],
      });
      expect(calls[0].query.get('return_sn')).toBe('R1');
    });

    it('uses Shopee\'s per-item refund when it sends one', async () => {
      reply('/api/v2/returns/get_return_detail', detail('REQUESTED', [returnItem({ refund_amount: 7.5 })], 7.5));

      const result = await adapters.returns.fetchReturn('R1');

      expect(result.state).toBe('REQUESTED');
      expect(result.lines[0].refundMyr).toBe('7.50');
    });

    it.each([
      ['JUDGING', 'REQUESTED'],
      ['PROCESSING', 'REQUESTED'],
      ['SELLER_DISPUTE', 'REQUESTED'],
      ['CLOSED', 'REJECTED'],
      ['CANCELLED', 'REJECTED'],
    ])('maps return status %s to %s', async (status, state) => {
      reply('/api/v2/returns/get_return_detail', detail(status, [returnItem()]));
      expect((await adapters.returns.fetchReturn('R1')).state).toBe(state);
    });
  });
});

describe('shopeeAdapters', () => {
  it('serves Shopee and Lazada from their HTTP clients when CHANNEL_MODE=http', async () => {
    const env = {
      CHANNEL_MODE: 'http',
      SHOPEE_PARTNER_ID: '1',
      SHOPEE_PARTNER_KEY: 'k',
      SHOPEE_BASE_URL: 'https://x.test',
      SHOPEE_SHOP_ID: '2',
      SHOPEE_PUSH_CALLBACK_URL: 'https://api.example.com/webhooks/shopee',
      LAZADA_APP_KEY: 'a',
      LAZADA_APP_SECRET: 's',
      LAZADA_SELLER_ID: '3',
    };
    @Global()
    @Module({
      providers: [
        { provide: ENV, useValue: env },
        { provide: PrismaService, useValue: {} },
      ],
      exports: [ENV, PrismaService],
    })
    class TestEnvModule {}
    const moduleRef = await Test.createTestingModule({ imports: [TestEnvModule, ChannelsModule] }).compile();

    const registry = moduleRef.get<ChannelRegistry>(CHANNEL_REGISTRY);

    expect(registry.SHOPEE?.orders).toBeInstanceOf(ShopeeFeeds);
    expect(registry.SHOPEE?.listings).toBeInstanceOf(ShopeeListingPublisher);
    expect(registry.LAZADA?.orders).toBeInstanceOf(LazadaChannel);
  });

  it('refuses to start without the http-mode settings or with a placeholder partner id', () => {
    const env = { SHOPEE_PARTNER_ID: '1', SHOPEE_PARTNER_KEY: 'k', SHOPEE_BASE_URL: 'https://x.test' };
    const complete = { ...env, SHOPEE_SHOP_ID: '2', SHOPEE_PUSH_CALLBACK_URL: 'https://api.example.com/webhooks/shopee' };
    expect(() => shopeeAdapters(env, {} as PrismaClient, LISTING_DEFAULTS.SHOPEE)).toThrow(/SHOPEE_SHOP_ID/);
    expect(() => shopeeAdapters({ ...complete, SHOPEE_PARTNER_ID: 'replace-me' }, {} as PrismaClient, LISTING_DEFAULTS.SHOPEE)).toThrow(
      /SHOPEE_PARTNER_ID to be the numeric partner id/,
    );
    expect(() => shopeeAdapters(complete, {} as PrismaClient, LISTING_DEFAULTS.SHOPEE)).not.toThrow();
  });
});
