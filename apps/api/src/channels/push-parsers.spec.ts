import { parseLazadaPush } from './lazada/lazada-push.js';
import { parseShopeePush } from './shopee/shopee-push.js';

const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

describe('parseShopeePush', () => {
  it('keys an order status push by order, status and update time (ADR 0007)', () => {
    const push = { data: { ordersn: '2212AB', status: 'READY_TO_SHIP', completed_scenario: '', update_time: 1700000000 }, shop_id: 7, code: 3, timestamp: 1700000001 };

    expect(parseShopeePush(body(push))).toEqual({ kind: 'ORDER', externalId: '2212AB', dedupeKey: '3:2212AB:READY_TO_SHIP:1700000000' });
  });

  it('keys a return update push by return, field, new value and update time', () => {
    const updated_values = [{ update_field: 'status', old_value: 'REQUESTED', new_value: 'ACCEPTED', update_time: 1700000000 }];
    const push = { data: { order_sn: '2212AB', return_sn: 'R1', updated_values }, shop_id: 7, code: 29, timestamp: 1700000001 };

    expect(parseShopeePush(body(push))).toEqual({ kind: 'RETURN', externalId: 'R1', dedupeKey: '29:R1:status:ACCEPTED:1700000000' });
  });

  it('keys a return push with several updates by all of them, so none is dropped as a duplicate', () => {
    const updated_values = [
      { update_field: 'status', old_value: 'REQUESTED', new_value: 'ACCEPTED', update_time: 1700000000 },
      { update_field: 'refund_amount', old_value: 20, new_value: 19.2, update_time: 1700000000 },
    ];
    const push = { data: { order_sn: '2212AB', return_sn: 'R1', updated_values }, shop_id: 7, code: 29, timestamp: 1700000001 };

    expect(parseShopeePush(body(push)).dedupeKey).toBe('29:R1:status:ACCEPTED:1700000000,refund_amount:19.2:1700000000');
  });

  it('marks other pushes, such as an expiring authorization, as OTHER', () => {
    expect(parseShopeePush(body({ data: {}, shop_id: 7, code: 12, timestamp: 1700000001 }))).toEqual({
      kind: 'OTHER',
      externalId: '7',
      dedupeKey: '12:7:1700000001',
    });
  });

  it('throws on a body of the wrong shape', () => {
    expect(() => parseShopeePush(body({ data: { ordersn: 'X' }, shop_id: 7, code: 3, timestamp: 1 }))).toThrow();
    expect(() => parseShopeePush(Buffer.from('not json'))).toThrow();
  });
});

describe('parseLazadaPush', () => {
  it('keys a trade order push by order line, status and update time (ADR 0007)', () => {
    const data = { order_status: 'pending', trade_order_id: 9001, trade_order_line_id: 9002, status_update_time: 1700000000 };
    const push = { seller_id: '55', message_type: 0, data, timestamp: 1700000001, site: 'lazada_my' };

    expect(parseLazadaPush(body(push))).toEqual({ kind: 'ORDER', externalId: '9001', dedupeKey: '0:9002:pending:1700000000' });
  });

  it('keys a reverse order push by reverse line, status and update time', () => {
    const data = {
      reverse_order_id: '300',
      reverse_order_line_id: '301',
      reverse_status: 'REFUND_SUCCESS',
      trade_order_id: '9001',
      trade_order_line_id: '9002',
      status_update_time: 1700000000,
    };
    const push = { seller_id: 55, message_type: 10, data, timestamp: 1700000001, site: 'lazada_my' };

    expect(parseLazadaPush(body(push))).toEqual({ kind: 'RETURN', externalId: '300', dedupeKey: '10:301:REFUND_SUCCESS:1700000000' });
  });

  it('marks other pushes, such as an expiring token, as OTHER', () => {
    expect(parseLazadaPush(body({ seller_id: '55', message_type: 8, data: {}, timestamp: 1700000001 }))).toMatchObject({
      kind: 'OTHER',
      dedupeKey: '8:55:1700000001',
    });
  });

  it('throws on a body of the wrong shape', () => {
    expect(() => parseLazadaPush(body({ seller_id: '55', message_type: 0, data: {}, timestamp: 1 }))).toThrow();
  });

  it('refuses a numeric id too large to be exact, instead of merging it with its neighbour', () => {
    const rawBody = Buffer.from(
      '{"seller_id":"55","message_type":0,"timestamp":1,"data":{"order_status":"pending","trade_order_id":"1","trade_order_line_id":9007199254740993,"status_update_time":1}}',
    );

    expect(() => parseLazadaPush(rawBody)).toThrow();
  });
});
