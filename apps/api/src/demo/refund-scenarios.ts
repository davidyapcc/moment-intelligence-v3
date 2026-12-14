import assert from 'node:assert/strict';
import type { Demo, DemoOrder, Product, RefundView } from './driver.js';

/** The brief's refund cases (before activation, after use, partial) on every channel, and a late webhook. */

/** The buyer's money going back out, as the ledger shows it. */
const out = (myr: string) => `-${myr}`;

/** The marketplace reports the order completed, so Shopee has escrow for it. */
async function complete(demo: Demo, order: DemoOrder) {
  demo.stub('SHOPEE').setOrderState(order.orderNo, 'COMPLETED');
  await demo.pushOrder('SHOPEE', order.orderNo);
  await demo.until('the order to complete', async () => {
    const { channelStatus } = await demo.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } });
    return channelStatus === 'COMPLETED';
  });
}

/** Waits for the fetch that follows an approved marketplace refund to store the platform's new figures. */
const refetched = (demo: Demo, order: DemoOrder, label: string) =>
  demo.until('the figures to be fetched again after the refund', async () =>
    (await demo.prisma.settlementEntry.count({ where: { orderId: order.orderId, label } })) > 0);

/** The provider credits the full cost of an eSIM that was never installed. */
async function creditInFull(demo: Demo, refund: RefundView) {
  for (const item of refund.items) await demo.recordCredit(item.id, item.costUsd);
}

export async function websiteRefunds(demo: Demo, th: Product) {
  demo.step('6. Website refund before activation');
  const unused = await demo.placeWebsiteOrder([[th, 1]]);
  const [first] = await demo.issue(unused);
  const before = await demo.refundWebsite(unused, [first!.id]);
  await creditInFull(demo, before);
  demo.say(`Approved MYR ${before.buyerRefundMyr} back to the buyer; the provider credited USD ${before.items[0]!.costUsd}`);
  const unusedProfit = await demo.printProfit(unused);
  assert.equal(unusedProfit.profitMyr, '0.00');
  assert.ok(unusedProfit.isFinal);

  demo.step('7. Website refund after use');
  const used = await demo.placeWebsiteOrder([[th, 1]]);
  const [installed] = await demo.issue(used);
  await demo.install(installed!.iccid!);
  const part = demo.half(th.prices.WEBSITE);
  const after = await demo.refundWebsite(used, [installed!.id], part);
  assert.equal(after.items[0]!.usage, 'IN_USE');
  await demo.recordCredit(after.items[0]!.id, '0');
  demo.say(`The eSIM is IN_USE: the admin returns only MYR ${part} and the provider credits nothing`);
  const usedProfit = await demo.printProfit(used);
  assert.equal(usedProfit.totals.BUYER_REFUND, out(part));
  assert.equal(usedProfit.totals.PROVIDER_CREDIT, '0.00');

  demo.step('8. Website partial refund: 1 of 3 eSIMs');
  const three = await demo.placeWebsiteOrder([[th, 3]]);
  const [refunded] = await demo.issue(three);
  await creditInFull(demo, await demo.refundWebsite(three, [refunded!.id]));
  const esims = await demo.waitForStatuses(three, ['REFUNDED', 'DELIVERED', 'DELIVERED']);
  const { body } = await demo.call<{ esims: unknown[] }>('GET', `/orders/${three.orderNo}/esims?email=${demo.buyer.email}`);
  assert.equal(body.esims.length, 2);
  demo.say(`eSIM ${esims[0]!.id} is REFUNDED and hidden from the buyer; the other 2 stay active`);
  const threeProfit = await demo.printProfit(three);
  assert.equal(threeProfit.totals.BUYER_REFUND, out(th.prices.WEBSITE));
  assert.ok(threeProfit.isFinal);
}

/** `order` is the delivered Shopee order: 1 x Thailand, then 2 x Singapore. */
export async function shopeeRefunds(demo: Demo, order: DemoOrder, th: Product, sg: Product) {
  demo.step('9. Shopee partial refund: 1 of the 2 Singapore eSIMs');
  const shopee = demo.stub('SHOPEE');
  const [, firstSg] = await demo.esimsOf(order);
  await demo.install(firstSg!.iccid!);
  demo.say(`The buyer installs eSIM ${firstSg!.id}, the first Singapore one`);
  const { externalReturnId } = shopee.addReturn(order.orderNo, { lines: [{ sellerSku: sg.productCode, quantity: 1 }] });
  await demo.pushReturn('SHOPEE', externalReturnId);
  await demo.until('the requested return', async () => (await demo.refundsOf(order))[0]);
  await demo.waitForStatuses(order, ['DELIVERED', 'DELIVERED', 'DELIVERED']);
  demo.say('Return requested: recorded, nothing about the eSIMs changes yet');
  shopee.setReturnState(externalReturnId, 'APPROVED');
  await demo.pushReturn('SHOPEE', externalReturnId);
  const [, , spared] = await demo.waitForStatuses(order, ['DELIVERED', 'DELIVERED', 'REFUNDED']);
  await creditInFull(demo, (await demo.refundsOf(order))[0]!);
  demo.say(`Approved by Shopee: it names only the model, so the unused eSIM ${spared!.id} is refunded, not the installed one`);

  demo.step('10. Shopee settles the order');
  await complete(demo, order);
  // Escrow after the refunded unit was taken out, as Shopee reports it.
  const kept = Number(th.prices.SHOPEE) + Number(sg.prices.SHOPEE);
  shopee.setSettlement(order.orderNo, {
    entries: [
      { kind: 'CHANNEL_INCOME', amountMyr: kept.toFixed(2), label: 'Order income', isFinal: true },
      { kind: 'FEE', amountMyr: (-kept * 0.08).toFixed(2), label: 'Commission fee', isFinal: true },
      { kind: 'FEE', amountMyr: (-kept * 0.04).toFixed(2), label: 'Service fee', isFinal: true },
    ],
  });
  const synced = await demo.admin<{ result: string }>('POST', `orders/${order.orderId}/settlement/sync`);
  assert.equal(synced.result, 'UPDATED');
  demo.say('POST /admin/orders/:id/settlement/sync replaces the estimate with escrow (also done every 6 hours)');
  const settled = await demo.printProfit(order);
  assert.equal(settled.totals.CHANNEL_INCOME, kept.toFixed(2));
  assert.ok(settled.isFinal);

  demo.step('11. Shopee refund before activation: the buyer cancels a paid order');
  const { order: cancelled } = await demo.placeMarketplaceOrder('SHOPEE', [[th, 1]]);
  await demo.issue(cancelled);
  shopee.setOrderState(cancelled.orderNo, 'CANCELLED');
  await demo.pushOrder('SHOPEE', cancelled.orderNo);
  await demo.waitForStatuses(cancelled, ['REFUNDED']);
  await creditInFull(demo, (await demo.refundsOf(cancelled))[0]!);
  demo.say('No return is sent for a cancellation: the app records the refund itself and drops the estimated income');
  const cancelledProfit = await demo.printProfit(cancelled);
  assert.equal(cancelledProfit.totals.CHANNEL_INCOME, '0.00');
  assert.equal(cancelledProfit.profitMyr, '0.00');

  demo.step('12. Shopee refund after use');
  const { order: used } = await demo.placeMarketplaceOrder('SHOPEE', [[th, 1]]);
  const [installed] = await demo.issue(used);
  await demo.install(installed!.iccid!);
  await complete(demo, used);
  // What escrow will report once Shopee has taken the refund out.
  shopee.setSettlement(used.orderNo, {
    entries: [{ kind: 'CHANNEL_INCOME', amountMyr: '0.00', label: 'Order income', isFinal: true }],
  });
  const returned = shopee.addReturn(used.orderNo, { state: 'APPROVED' });
  await demo.pushReturn('SHOPEE', returned.externalReturnId);
  await demo.waitForStatuses(used, ['REFUNDED']);
  await refetched(demo, used, 'Order income');
  const [refund] = await demo.refundsOf(used);
  assert.equal(refund!.items[0]!.usage, 'IN_USE');
  await demo.recordCredit(refund!.items[0]!.id, '0');
  demo.say('The eSIM is IN_USE and the provider credits nothing: its cost is the loss. Escrow was fetched again by itself');
  const usedProfit = await demo.printProfit(used);
  assert.equal(usedProfit.profitMyr, usedProfit.totals.ESIM_COST);
}

export async function lazadaRefunds(demo: Demo, th: Product) {
  demo.step('13. Lazada refund before activation');
  const lazada = demo.stub('LAZADA');
  const { order: unused } = await demo.placeMarketplaceOrder('LAZADA', [[th, 1]]);
  await demo.issue(unused);
  lazada.setSettlement(unused.orderNo, {
    entries: [
      { kind: 'CHANNEL_INCOME', amountMyr: th.prices.LAZADA, label: 'Item Price Credit', isFinal: true },
      { kind: 'BUYER_REFUND', amountMyr: out(th.prices.LAZADA), label: 'Item Price Reversal', isFinal: true },
    ],
  });
  const returned = lazada.addReturn(unused.orderNo, { state: 'APPROVED' });
  await demo.pushReturn('LAZADA', returned.externalReturnId);
  await demo.waitForStatuses(unused, ['REFUNDED']);
  await refetched(demo, unused, 'Item Price Reversal');
  await creditInFull(demo, (await demo.refundsOf(unused))[0]!);
  demo.say('Never installed: the buyer gets everything back and the provider credits the full cost');
  const unusedProfit = await demo.printProfit(unused);
  assert.equal(unusedProfit.profitMyr, '0.00');
  assert.ok(unusedProfit.isFinal);

  demo.step('14. Lazada partial refund after use, matched by line id');
  const { order, lineIds } = await demo.placeMarketplaceOrder('LAZADA', [[th, 3]]);
  const esims = await demo.issue(order);
  await demo.install(esims[0]!.iccid!);
  const price = Number(th.prices.LAZADA);
  // What Lazada's finance API will report once it has taken the refund out.
  lazada.setSettlement(order.orderNo, {
    entries: [
      { kind: 'CHANNEL_INCOME', amountMyr: (price * 3).toFixed(2), label: 'Item Price Credit', isFinal: false },
      { kind: 'BUYER_REFUND', amountMyr: (-price).toFixed(2), label: 'Item Price Reversal', isFinal: false },
      { kind: 'FEE', amountMyr: (-price * 2 * 0.08).toFixed(2), label: 'Commission', isFinal: false },
    ],
  });
  const { externalReturnId } = lazada.addReturn(order.orderNo, {
    state: 'APPROVED',
    lines: [{ sellerSku: th.productCode, quantity: 1 }],
  });
  await demo.pushReturn('LAZADA', externalReturnId);
  const after = await demo.waitForStatuses(order, ['REFUNDED', 'DELIVERED', 'DELIVERED']);
  demo.say(`Lazada names line ${lineIds[0]![0]}, so eSIM ${after[0]!.id} is refunded, although Shopee's rule would spare it`);
  await refetched(demo, order, 'Item Price Reversal');
  const [refund] = await demo.refundsOf(order);
  assert.equal(refund!.items[0]!.usage, 'IN_USE');
  await demo.recordCredit(refund!.items[0]!.id, '0.50');
  demo.say('The provider credits only USD 0.50 for a used eSIM');
  const profit = await demo.printProfit(order);
  assert.equal(profit.totals.BUYER_REFUND, out(th.prices.LAZADA));
}

export async function lateWebhook(demo: Demo, th: Product) {
  demo.step('15. Provider webhook arriving after a refund (the ERROR log line is expected)');
  const order = await demo.placeWebsiteOrder([[th, 1]]);
  const [esim] = await demo.waitForPurchases(order);
  const refund = await demo.refundWebsite(order, [esim!.id]);
  await demo.providerResult(esim!.providerPurchases[0]!.orderNo!);
  const [late] = await demo.waitForStatuses(order, ['REFUNDED']);
  assert.ok(late!.iccid && late!.flaggedReason);
  demo.say(`Refunded while still being bought. The eSIM is stored, not delivered, and flagged: "${late!.flaggedReason}"`);
  await demo.recordCredit(refund.items[0]!.id, refund.items[0]!.costUsd);
  demo.say('The money was spent, so the cost counts until the admin records the credit (done here)');
  assert.equal((await demo.printProfit(order)).profitMyr, '0.00');
}
