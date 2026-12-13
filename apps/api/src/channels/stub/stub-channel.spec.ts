import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ENV } from '../../config/env.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { CHANNEL_REGISTRY, type ChannelRegistry } from '../channel-adapters.js';
import { ChannelsModule } from '../channels.module.js';
import { LazadaChannel } from '../lazada/lazada-channel.js';
import { StubChannel } from './stub-channel.js';

const SECRET = 'push-secret';

describe.each(['SHOPEE', 'LAZADA'] as const)('StubChannel %s', (channel) => {
  let stub: StubChannel;

  beforeEach(() => {
    stub = new StubChannel(channel, SECRET);
  });

  const draft = {
    externalItemId: null,
    title: 'Thailand eSIM',
    description: 'Thailand eSIM',
    tierNames: ['Data', 'Days'],
    variations: [
      { sellerSku: 'TH-1GB-7D', externalSkuId: null, tierValues: ['1GB/Day', '7 Days'], priceMyr: '19.20' },
      { sellerSku: 'TH-2GB-7D', externalSkuId: null, tierValues: ['2GB/Day', '7 Days'], priceMyr: '25.60' },
    ],
  };

  it('publishes a listing, then keeps its ids on update', async () => {
    const created = await stub.publish(draft);
    const skuIds = created.skus.map((s) => s.externalSkuId);
    const updated = await stub.publish({
      ...draft,
      externalItemId: created.externalItemId,
      variations: draft.variations.map((v, i) => ({ ...v, externalSkuId: skuIds[i] })),
    });

    expect(created.skus.map((s) => s.sellerSku)).toEqual(['TH-1GB-7D', 'TH-2GB-7D']);
    expect(new Set(skuIds).size).toBe(2);
    expect(updated).toEqual(created);
    await expect(stub.publish({ ...draft, externalItemId: 'nope' })).rejects.toThrow(/no item nope/);
  });

  it('records price updates and refuses an unknown SKU', async () => {
    const { externalItemId, skus } = await stub.publish(draft);
    const update = { externalSkuId: skus[0].externalSkuId, sellerSku: 'TH-1GB-7D', priceMyr: '18.00' };

    await stub.updatePrices(externalItemId, [update]);

    expect(stub.priceUpdates).toEqual([{ externalItemId, prices: [update] }]);
    expect(stub.published.get(externalItemId)?.variations.map((v) => v.priceMyr)).toEqual(['18.00', '25.60']);
    await expect(stub.updatePrices(externalItemId, [{ ...update, externalSkuId: 'x' }])).rejects.toThrow(/no SKU x/);
  });

  it('serves a canned order with one line id per unit on Lazada and per line on Shopee', async () => {
    const { externalOrderId } = stub.addOrder({ lines: [{ sellerSku: 'TH-1GB-7D', quantity: 3, unitPriceMyr: '19.20' }] });

    const order = await stub.fetchOrder(externalOrderId);

    expect(order).toMatchObject({ state: 'READY', rawStatus: channel === 'SHOPEE' ? 'READY_TO_SHIP' : 'pending' });
    expect(order.lines[0]).toMatchObject({ sellerSku: 'TH-1GB-7D', quantity: 3, unitPriceMyr: '19.20', externalSkuId: null });
    expect(order.lines[0].externalLineIds).toHaveLength(channel === 'LAZADA' ? 3 : 1);
  });

  it('emits signed order pushes whose dedupe key changes with the status, not on a repeat', () => {
    const { externalOrderId } = stub.addOrder({ state: 'AWAITING_PAYMENT', lines: [{ sellerSku: 'A', quantity: 1, unitPriceMyr: '10.00' }] });
    const unpaid = stub.orderPush(externalOrderId, 1700000000);
    const repeat = stub.orderPush(externalOrderId, 1700000000);
    stub.setOrderState(externalOrderId, 'READY');
    const paid = stub.orderPush(externalOrderId, 1700000100);

    expect(stub.verifyPush(unpaid.rawBody, unpaid.headers)).toBe(true);
    const keys = [unpaid, repeat, paid].map((p) => stub.parsePush(p.rawBody));
    expect(keys[0]).toMatchObject({ kind: 'ORDER', externalId: externalOrderId });
    expect(keys[1].dedupeKey).toBe(keys[0].dedupeKey);
    expect(keys[2].dedupeKey).not.toBe(keys[0].dedupeKey);
  });

  it('rejects a push whose body or signature was changed', () => {
    const { externalOrderId } = stub.addOrder({ lines: [{ sellerSku: 'A', quantity: 1, unitPriceMyr: '10.00' }] });
    const push = stub.orderPush(externalOrderId);

    expect(stub.verifyPush(Buffer.from(push.rawBody.toString().replace('}', ' }')), push.headers)).toBe(false);
    expect(stub.verifyPush(push.rawBody, { authorization: 'f'.repeat(64) })).toBe(false);
    expect(stub.verifyPush(push.rawBody, {})).toBe(false);
    expect(new StubChannel(channel, 'other-secret').verifyPush(push.rawBody, push.headers)).toBe(false);
  });

  it('records deliveries', async () => {
    const order = stub.addOrder({ lines: [{ sellerSku: 'A', quantity: 2, unitPriceMyr: '10.00' }] });

    await stub.markDelivered(order.externalOrderId, order.lines[0].externalLineIds);

    expect(stub.deliveries).toEqual([{ externalOrderId: order.externalOrderId, externalLineIds: order.lines[0].externalLineIds }]);
  });

  it('serves canned settlement entries that follow the sign rules', async () => {
    const { externalOrderId } = stub.addOrder({ lines: [{ sellerSku: 'A', quantity: 2, unitPriceMyr: '19.20' }] });
    expect(await stub.fetchSettlement(externalOrderId)).toEqual([]);

    stub.setSettlement(externalOrderId, { isFinal: true });
    const entries = await stub.fetchSettlement(externalOrderId);

    expect(entries[0]).toEqual({
      kind: 'CHANNEL_INCOME',
      amountMyr: '38.40',
      label: channel === 'SHOPEE' ? 'Order income' : 'Item Price Credit',
      isFinal: true,
    });
    expect(entries.slice(1).every((e) => e.kind === 'FEE' && Number(e.amountMyr) <= 0 && e.isFinal)).toBe(true);
    expect(entries).toHaveLength(channel === 'SHOPEE' ? 4 : 3);
  });

  it('serves a partial return with its push', async () => {
    const order = stub.addOrder({
      lines: [
        { sellerSku: 'A', quantity: 3, unitPriceMyr: '19.20' },
        { sellerSku: 'B', quantity: 1, unitPriceMyr: '5.00' },
      ],
    });
    const { externalReturnId } = stub.addReturn(order.externalOrderId, { lines: [{ sellerSku: 'A', quantity: 2 }] });
    stub.setReturnState(externalReturnId, 'APPROVED');

    const ret = await stub.fetchReturn(externalReturnId);
    const push = stub.returnPush(externalReturnId);

    expect(ret).toMatchObject({ externalOrderId: order.externalOrderId, state: 'APPROVED', buyerRefundMyr: '38.40' });
    expect(ret.lines).toEqual([
      {
        sellerSku: 'A',
        externalSkuId: null,
        quantity: 2,
        refundMyr: '38.40',
        externalLineIds: channel === 'LAZADA' ? order.lines[0].externalLineIds.slice(0, 2) : [],
      },
    ]);
    expect(stub.verifyPush(push.rawBody, push.headers)).toBe(true);
    expect(stub.parsePush(push.rawBody)).toMatchObject({ kind: 'RETURN', externalId: externalReturnId });
    expect(() => stub.addReturn(order.externalOrderId, { lines: [{ sellerSku: 'B', quantity: 2 }] })).toThrow(/cannot return/);
  });

  it('fails the next call when told to, then recovers', async () => {
    const { externalOrderId } = stub.addOrder({ lines: [{ sellerSku: 'A', quantity: 1, unitPriceMyr: '10.00' }] });
    stub.failNext(new Error('error_rate_limit'));

    await expect(stub.fetchOrder(externalOrderId)).rejects.toThrow('error_rate_limit');
    await expect(stub.fetchOrder(externalOrderId)).resolves.toBeDefined();
    await expect(stub.fetchOrder('missing')).rejects.toThrow(/no order missing/);
  });
});

describe('ChannelsModule', () => {
  // The adapters only reach the database when they need a token, so an empty Prisma will do.
  const registryFor = async (env: Record<string, string>): Promise<ChannelRegistry> => {
    @Global()
    @Module({ providers: [{ provide: ENV, useValue: env }, { provide: PrismaService, useValue: {} }], exports: [ENV, PrismaService] })
    class TestEnvModule {}
    const moduleRef = await Test.createTestingModule({ imports: [TestEnvModule, ChannelsModule] }).compile();
    return moduleRef.get<ChannelRegistry>(CHANNEL_REGISTRY);
  };

  it('registers stub adapters for Shopee and Lazada and none for the website', async () => {
    const registry = await registryFor({ CHANNEL_MODE: 'stub', SHOPEE_PARTNER_KEY: 'k', LAZADA_APP_SECRET: 's' });

    expect(registry.WEBSITE).toBeUndefined();
    expect(registry.SHOPEE?.orders).toBeInstanceOf(StubChannel);
    expect((registry.LAZADA?.listings as StubChannel).channel).toBe('LAZADA');
  });

  it('registers the Lazada client when CHANNEL_MODE=http', async () => {
    const env = { CHANNEL_MODE: 'http', SHOPEE_PARTNER_KEY: 'k', LAZADA_APP_KEY: 'a', LAZADA_APP_SECRET: 's', LAZADA_SELLER_ID: '2002' };
    const registry = await registryFor(env);

    expect(registry.LAZADA?.orders).toBeInstanceOf(LazadaChannel);
    expect(registry.SHOPEE?.orders).toBeInstanceOf(StubChannel);
  });
});
