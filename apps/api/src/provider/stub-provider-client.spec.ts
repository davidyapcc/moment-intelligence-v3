import { ProviderError } from './provider-client.js';
import { StubProviderClient } from './stub-provider-client.js';
import { verifyWebhook } from './webhook-signature.js';

const SECRET = 'webhook-secret';

describe('StubProviderClient', () => {
  it('returns the same orderNo for a repeated idempotency key', async () => {
    const stub = new StubProviderClient(SECRET);

    const first = await stub.createOrder('A', 'SHP-1-1', 'key-1');
    const again = await stub.createOrder('A', 'SHP-1-1', 'key-1');
    const other = await stub.createOrder('A', 'SHP-1-2', 'key-2');

    expect(again).toBe(first);
    expect(other).not.toBe(first);
    expect(await stub.findOrders({ channelOrderNo: 'SHP-1-2' })).toEqual([
      { orderNo: other, channelOrderNo: 'SHP-1-2', productCode: 'A', orderStatus: 'NOTACTIVE' },
    ]);
  });

  it('emits a signed order-created webhook with the issued eSIM', async () => {
    const stub = new StubProviderClient(SECRET);
    const orderNo = await stub.createOrder('A', 'SHP-1-1', 'key-1');

    const webhook = stub.orderCreatedWebhook(orderNo);

    expect(verifyWebhook(webhook, SECRET)).toBe(true);
    expect(webhook).toMatchObject({
      code: '0000',
      data: { eventType: 1, idempotencyKey: 'key-1', orderInfo: { orderNo, channelOrderNo: 'SHP-1-1' } },
    });
    const [order] = await stub.findOrders({ orderNo });
    expect(order?.cardInfo?.iccid).toMatch(/^\d{19}$/);
  });

  it('emits a signed failure webhook with the given code', async () => {
    const stub = new StubProviderClient(SECRET);
    const orderNo = await stub.createOrder('A', 'SHP-1-1', 'key-1');

    const webhook = stub.orderCreatedWebhook(orderNo, '5044');

    expect(verifyWebhook(webhook, SECRET)).toBe(true);
    expect(webhook).toMatchObject({ code: '5044', data: { eventType: 1, idempotencyKey: 'key-1' } });
  });

  it('fails the next call with a queued error, then recovers', async () => {
    const stub = new StubProviderClient(SECRET);
    stub.failNext(new ProviderError('balance too low', false, '5000', '4010'));

    await expect(stub.createOrder('A', 'SHP-1-1', 'key-1')).rejects.toMatchObject({ subCode: '4010' });
    await expect(stub.createOrder('A', 'SHP-1-1', 'key-1')).resolves.toMatch(/^PVSTUB/);
  });

  it('does not reuse an orderNo after a restart, since the database keeps the old ones', async () => {
    const first = await new StubProviderClient('secret').createOrder('A', 'SHP-1-1', 'key-1');

    await expect(new StubProviderClient('secret').createOrder('A', 'SHP-2-1', 'key-2')).resolves.not.toBe(first);
  });
});
