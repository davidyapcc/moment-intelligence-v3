import { LazadaError } from './lazada-client.js';
import {
  lazadaRefundState,
  orderItemSchema,
  parseLazadaTime,
  reverseOrderSchema,
  toChannelOrder,
  toChannelReturn,
  toSettlementEntry,
  transactionSchema,
} from './lazada-mapping.js';

const order = { order_id: '300', created_at: '2026-12-01 10:00:00 +0800' };
const item = (id: string, status: string, sku = 'CKH-1', price: string | number = '19.90') =>
  orderItemSchema.parse({ order_item_id: id, status, sku, sku_id: `sku-${sku}`, item_price: price, currency: 'MYR' });

describe('toChannelOrder', () => {
  it('groups one-item-per-unit rows into quantities, keeping every order_item_id', () => {
    const result = toChannelOrder(order, [item('1', 'pending'), item('2', 'pending', 'CKH-2', 5), item('3', 'pending')]);

    expect(result).toEqual({
      externalOrderId: '300',
      rawStatus: 'pending',
      state: 'READY',
      placedAt: new Date('2026-12-01T02:00:00Z'),
      lines: [
        { sellerSku: 'CKH-1', externalSkuId: 'sku-CKH-1', quantity: 2, unitPriceMyr: '19.90', externalLineIds: ['1', '3'] },
        { sellerSku: 'CKH-2', externalSkuId: 'sku-CKH-2', quantity: 1, unitPriceMyr: '5.00', externalLineIds: ['2'] },
      ],
    });
  });

  it('keeps units of one SKU sold at different prices on separate lines', () => {
    const { lines } = toChannelOrder(order, [item('1', 'pending'), item('2', 'pending', 'CKH-1', '17.90')]);

    expect(lines.map((l) => [l.unitPriceMyr, l.quantity])).toEqual([['19.90', 1], ['17.90', 1]]);
  });

  it.each([
    [['unpaid', 'unpaid'], 'AWAITING_PAYMENT'],
    [['unpaid', 'canceled'], 'AWAITING_PAYMENT'],
    [['pending', 'pending'], 'READY'],
    [['pending', 'delivered'], 'READY'],
    [['delivered', 'delivered'], 'READY'],
    [['confirmed', 'confirmed'], 'COMPLETED'],
    [['canceled', 'canceled'], 'CANCELLED'],
  ])('maps item statuses %j to %s', (statuses, state) => {
    expect(toChannelOrder(order, statuses.map((s, i) => item(String(i), s))).state).toBe(state);
  });

  it('leaves cancelled units out of the lines and keeps every status in rawStatus', () => {
    const result = toChannelOrder(order, [item('1', 'pending'), item('2', 'canceled')]);

    expect(result).toMatchObject({ state: 'READY', rawStatus: 'canceled,pending' });
    expect(result.lines).toEqual([expect.objectContaining({ quantity: 1, externalLineIds: ['1'] })]);
  });

  it('refuses an order in another currency and one with no items', () => {
    const sgd = orderItemSchema.parse({ order_item_id: '1', status: 'pending', sku: 'X', item_price: '1.00', currency: 'SGD' });
    expect(() => toChannelOrder(order, [sgd])).toThrow(/SGD, not MYR/);
    expect(() => toChannelOrder(order, [])).toThrow(LazadaError);
  });
});

describe('parseLazadaTime', () => {
  it('reads Lazada order times with their offset', () => {
    expect(parseLazadaTime('2014-10-15 18:36:05 +0800')).toEqual(new Date('2014-10-15T10:36:05Z'));
    expect(parseLazadaTime('2019-06-24T23:59:59+08:00')).toEqual(new Date('2019-06-24T15:59:59Z'));
  });

  it('throws on a time it cannot read', () => {
    expect(() => parseLazadaTime('yesterday')).toThrow(/unreadable time/);
  });
});

describe('toSettlementEntry', () => {
  const tx = (fee_type: string | number, amount: string, fee_name = 'name', paid_status = 'Not paid') =>
    toSettlementEntry(transactionSchema.parse({ fee_type, amount, fee_name, paid_status }));

  it('maps the fee types ADR 0010 names', () => {
    expect(tx('13', '19.90', 'Item Price Credit')).toEqual({ kind: 'CHANNEL_INCOME', amountMyr: '19.90', label: 'Item Price Credit', isFinal: false });
    expect(tx(16, '-1.59', 'Commission').kind).toBe('FEE');
    expect(tx('3', '-0.40', 'Payment Fee').kind).toBe('FEE');
    expect(tx('117', '-0.20').kind).toBe('FEE');
    expect(tx('14', '-19.90', 'Reversal Item Price').kind).toBe('BUYER_REFUND');
  });

  it('classes an unknown fee type by its sign and labels it with fee_name', () => {
    expect(tx('59', '2.00', 'Item Price Subsidy')).toMatchObject({ kind: 'CHANNEL_INCOME', label: 'Item Price Subsidy' });
    expect(tx('999', '-0.62', 'Some new fee')).toMatchObject({ kind: 'FEE', amountMyr: '-0.62', label: 'Some new fee' });
  });

  it('classes a known code of the unexpected sign by its sign, so the entry stays within the CHECK', () => {
    expect(tx('16', '1.59', 'Commission').kind).toBe('CHANNEL_INCOME');
    expect(tx('13', '-19.90', 'Item Price Credit').kind).toBe('FEE');
  });

  it('is final only once Lazada has paid it', () => {
    expect(tx('13', '1.00', 'x', 'Paid').isFinal).toBe(true);
    expect(tx('13', '1.00', 'x', 'Yes').isFinal).toBe(true);
    expect(tx('13', '1.00', 'x', 'No').isFinal).toBe(false);
  });

  it('falls back to transaction_type, then the code, for a label', () => {
    expect(toSettlementEntry(transactionSchema.parse({ fee_type: '3', amount: '-1', transaction_type: 'Payment Fee' })).label).toBe('Payment Fee');
    expect(toSettlementEntry(transactionSchema.parse({ fee_type: '3', amount: '-1' })).label).toBe('fee_type 3');
  });
});

describe('lazadaRefundState', () => {
  it.each([
    ['REQUEST_INITIATE', 'REQUESTED'],
    ['SELLER_AGREE_REFUND', 'APPROVED'],
    ['REFUND_SUCCESS', 'APPROVED'],
    ['CANCEL_SUCCESS', 'APPROVED'],
    ['REQUEST_REJECT', 'REJECTED'],
    ['REQUEST_CANCEL', 'REJECTED'],
    ['CANCEL_INIT', 'REQUESTED'],
    ['RTM_INIT', 'REQUESTED'],
    ['RTW_REFUND_PENDING', 'APPROVED'],
    ['REFUND_PENDING', 'APPROVED'],
    ['RTW_REJECT', 'REJECTED'],
    ['RTM_CANCELED', 'REJECTED'],
    ['REFUND_REJECTED', 'REJECTED'],
    ['SOMETHING_NEW', 'REQUESTED'],
  ])('maps %s to %s', (status, state) => {
    expect(lazadaRefundState(status)).toBe(state);
  });
});

describe('toChannelReturn', () => {
  const line = (id: string, status: string, sku: string, refundCents: number | string) => ({
    reverse_order_line_id: `R${id}`,
    trade_order_line_id: id,
    reverse_status: status,
    seller_sku_id: sku,
    platform_sku_id: `sku-${sku}`,
    refund_amount: refundCents,
  });
  const reverse = (...lines: ReturnType<typeof line>[]) =>
    toChannelReturn(reverseOrderSchema.parse({ reverse_order_id: '700', trade_order_id: '300', reverseOrderLineDTOList: lines }));

  it('converts cents and groups units by seller SKU', () => {
    expect(reverse(line('1', 'REFUND_SUCCESS', 'CKH-1', '1990'), line('3', 'REFUND_SUCCESS', 'CKH-1', 1990), line('2', 'REFUND_SUCCESS', 'CKH-2', 500))).toEqual({
      externalReturnId: '700',
      externalOrderId: '300',
      rawStatus: 'REFUND_SUCCESS',
      state: 'APPROVED',
      buyerRefundMyr: '44.80',
      lines: [
        { sellerSku: 'CKH-1', externalSkuId: 'sku-CKH-1', quantity: 2, refundMyr: '39.80', externalLineIds: ['1', '3'] },
        { sellerSku: 'CKH-2', externalSkuId: 'sku-CKH-2', quantity: 1, refundMyr: '5.00', externalLineIds: ['2'] },
      ],
    });
  });

  it('is REQUESTED while any unit is, and leaves rejected units out unless all were rejected', () => {
    const pending = reverse(line('1', 'REQUEST_INITIATE', 'CKH-1', 1990), line('2', 'REFUND_SUCCESS', 'CKH-1', 1990));
    expect(pending).toMatchObject({ state: 'REQUESTED', rawStatus: 'REFUND_SUCCESS,REQUEST_INITIATE' });

    const partial = reverse(line('1', 'REQUEST_REJECT', 'CKH-1', 1990), line('2', 'REFUND_SUCCESS', 'CKH-1', 1990));
    expect(partial).toMatchObject({ state: 'APPROVED', buyerRefundMyr: '19.90' });
    expect(partial.lines).toEqual([expect.objectContaining({ quantity: 1, refundMyr: '19.90', externalLineIds: ['2'] })]);

    const rejected = reverse(line('1', 'REQUEST_REJECT', 'CKH-1', 1990), line('2', 'RTW_REJECT', 'CKH-1', 1990));
    expect(rejected).toMatchObject({ state: 'REJECTED', buyerRefundMyr: '0.00' });
    expect(rejected.lines).toEqual([expect.objectContaining({ quantity: 2, refundMyr: '0.00', externalLineIds: ['1', '2'] })]);
  });

  it('refuses a refund amount that is not whole cents', () => {
    expect(() => reverseOrderSchema.parse({ reverse_order_id: '7', trade_order_id: '3', reverseOrderLineDTOList: [line('1', 'X', 'S', '19.90')] })).toThrow();
  });
});
