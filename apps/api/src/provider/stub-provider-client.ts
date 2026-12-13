import { randomInt } from 'node:crypto';
import type { FindOrdersQuery, ProviderClient, ProviderError, ProviderOrder } from './provider-client.js';
import { signWebhook } from './webhook-signature.js';

/** A signed provider webhook body, as the provider would POST it. */
export type WebhookBody = Record<string, unknown> & { sign: string };

/**
 * In-memory provider for tests and local runs (there is no live sandbox). Idempotent per key
 * like the real one; webhooks are not sent, the caller takes them from orderCreatedWebhook.
 */
export class StubProviderClient implements ProviderClient {
  private readonly ordersByKey = new Map<string, ProviderOrder>();
  private queuedError?: ProviderError;

  constructor(private readonly webhookSecret: string) {}

  /** The next createOrder or findOrders call rejects with this error. */
  failNext(error: ProviderError): void {
    this.queuedError = error;
  }

  async createOrder(productCode: string, channelOrderNo: string, idempotencyKey: string): Promise<string> {
    this.throwQueuedError();
    const existing = this.ordersByKey.get(idempotencyKey);
    if (existing) return existing.orderNo;
    // Random, so a restart never reissues a number the database already holds (it is unique there).
    const orderNo = `PVSTUB${String(randomInt(10_000_000_000)).padStart(10, '0')}`;
    this.ordersByKey.set(idempotencyKey, { orderNo, channelOrderNo, productCode, orderStatus: 'NOTACTIVE' });
    return orderNo;
  }

  async findOrders(query: FindOrdersQuery): Promise<ProviderOrder[]> {
    this.throwQueuedError();
    return [...this.ordersByKey.values()].filter(
      (order) =>
        (query.orderNo === undefined || order.orderNo === query.orderNo) &&
        (query.channelOrderNo === undefined || order.channelOrderNo === query.channelOrderNo),
    );
  }

  /**
   * The signed order-created webhook (§7.2) for an order this stub took: the issued eSIM, or,
   * with a failureCode such as '5044' (no card available), the failed issue.
   */
  orderCreatedWebhook(orderNo: string, failureCode?: string): WebhookBody {
    const entry = [...this.ordersByKey].find(([, order]) => order.orderNo === orderNo);
    if (!entry) throw new Error(`Stub provider has no order ${orderNo}`);
    const [idempotencyKey, order] = entry;
    const event = { eventType: 1, businessType: 'ESIM', idempotencyKey };

    if (failureCode) {
      const orderInfo = { orderNo, channelOrderNo: order.channelOrderNo };
      return this.signed({ code: failureCode, msg: 'failed', data: { ...event, orderInfo } });
    }

    const iccid = `899725023${orderNo.slice(-10)}`;
    const qrCode = `LPA:1$rsp.stub-provider.example$${orderNo}`;
    this.ordersByKey.set(idempotencyKey, { ...order, qrCode, cardInfo: { iccid } });
    const orderInfo = {
      orderNo,
      channelOrderNo: order.channelOrderNo,
      iccid,
      qrCode,
      createdTime: providerTime(new Date()),
      orderType: 'MULTIPLEMONTHS_AUTO',
    };
    return this.signed({ code: '0000', msg: 'success', data: { ...event, orderInfo } });
  }

  private signed(body: Record<string, unknown>): WebhookBody {
    const withTime = { ...body, timestamp: providerTime(new Date()) };
    return { ...withTime, sign: signWebhook(withTime, this.webhookSecret) };
  }

  private throwQueuedError(): void {
    const error = this.queuedError;
    this.queuedError = undefined;
    if (error) throw error;
  }
}

/** The provider's time format, `yyyy-MM-dd'T'HH:mm:ss'Z'` (§1). */
function providerTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
