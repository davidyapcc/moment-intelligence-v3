import assert from 'node:assert/strict';
import type { Demo, Product } from './driver.js';

/** Orders arriving and eSIMs being bought: website, Shopee, duplicates and provider failure. */

export async function websiteOrder(demo: Demo, th: Product) {
  demo.step('1. Website order, bought one eSIM per unit and delivered');
  const order = await demo.placeWebsiteOrder([[th, 2]]);
  demo.say(`POST /orders ${order.orderNo}: 2 x ${th.productCode} at MYR ${th.prices.WEBSITE}`);
  const esims = await demo.issue(order);
  const { body } = await demo.call<{ esims: { id: number; status: string; lpaString: string }[] }>(
    'GET',
    `/orders/${order.orderNo}/esims?email=${demo.buyer.email}`,
  );
  for (const esim of body.esims) demo.say(`eSIM ${esim.id} ${esim.status}: ${esim.lpaString}`);

  const repeat = await demo.call('POST', '/orders', { body: demo.orderBody(order.orderNo, [[th, 2]]) });
  assert.equal(repeat.status, 200);
  assert.equal((await demo.esimsOf(order)).length, esims.length);
  demo.say('The same order posted again answers 200 and buys nothing more');
  await demo.printProfit(order);
}

/** Leaves the order delivered, for the refund and settlement scenarios to use. */
export async function shopeeOrder(demo: Demo, th: Product, sg: Product) {
  demo.step('2. Shopee order with two items, one of quantity 2');
  const { order, updateTime } = await demo.placeMarketplaceOrder('SHOPEE', [
    [th, 1],
    [sg, 2],
  ]);
  demo.say(`Push for ${order.orderNo}: fetched and stored, 1 x ${th.productCode} and 2 x ${sg.productCode}`);
  const esims = await demo.issue(order);
  assert.equal(esims.length, 3);
  demo.say('3 eSIMs bought from the provider and delivered');

  demo.step('3. Duplicate order push');
  await demo.pushOrder('SHOPEE', order.orderNo, updateTime);
  const events = () =>
    demo.prisma.inboundEvent.findMany({ where: { source: 'SHOPEE', payload: { path: ['data', 'ordersn'], equals: order.orderNo } } });
  assert.equal((await events()).length, 1);
  demo.say('The identical push again: acknowledged, stored once, nothing queued');
  await demo.pushOrder('SHOPEE', order.orderNo);
  await demo.until('the second push to be processed', async () => {
    const stored = await events();
    return stored.length === 2 && stored.every((event) => event.processedAt);
  });
  assert.equal((await demo.esimsOf(order)).length, 3);
  demo.say('A newer push for the same order: fetched again, still 3 eSIMs');
  return order;
}

export async function duplicateWebhook(demo: Demo, th: Product) {
  demo.step('4. Duplicate provider webhook');
  const order = await demo.placeWebsiteOrder([[th, 1]]);
  const [esim] = await demo.waitForPurchases(order);
  const webhook = demo.providerCreatedWebhook(esim!.providerPurchases[0]!.orderNo!);
  await demo.providerWebhook(webhook);
  await demo.providerWebhook(webhook);
  await demo.waitForStatuses(order, ['DELIVERED']);
  const costs = await demo.prisma.settlementEntry.count({ where: { orderId: order.orderId, kind: 'ESIM_COST' } });
  assert.equal(costs, 1);
  const deliveries = await demo.prisma.outboxMessage.count({
    where: { type: 'deliver-esim', payload: { path: ['esimId'], equals: esim!.id } },
  });
  assert.equal(deliveries, 1);
  demo.say('Sent twice: one eSIM, one cost entry, one delivery');
}

export async function providerFailure(demo: Demo, th: Product) {
  demo.step('5. Provider failure, then an admin retry (the ERROR log line is expected)');
  const order = await demo.placeWebsiteOrder([[th, 1]]);
  const [esim] = await demo.waitForPurchases(order);
  await demo.providerResult(esim!.providerPurchases[0]!.orderNo!, '5044');
  await demo.waitForStatuses(order, ['FAILED']);
  demo.say(`Provider answers 5044 (no card available): eSIM ${esim!.id} is FAILED, listed by GET /admin/esims?status=FAILED`);
  await demo.admin('POST', `esims/${esim!.id}/retry`);
  await demo.until('the retry to reach the provider', async () => {
    const [retried] = await demo.esimsOf(order);
    return retried!.providerPurchases.length === 2 && retried!.providerPurchases[1]!.orderNo;
  });
  const [retried] = await demo.issue(order);
  assert.notEqual(retried!.providerPurchases[0]!.idempotencyKey, retried!.providerPurchases[1]!.idempotencyKey);
  demo.say('POST /admin/esims/:id/retry buys again with a new idempotency key: DELIVERED');
}
