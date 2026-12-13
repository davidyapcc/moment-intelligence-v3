import { z } from 'zod';
import type { ParsedPush } from '../channel-adapters.js';

// Lazada push envelope (docs/research/lazada-open-platform.md, Push). Ids come as strings or numbers;
// int() refuses numbers past 2^53, which JSON.parse has already rounded and would merge two ids.
const id = z.union([z.string().min(1), z.number().int()]).transform(String);

const envelopeSchema = z.object({ message_type: z.number().int(), seller_id: id, timestamp: z.number(), data: z.unknown() });

const tradeOrderSchema = z.object({
  trade_order_id: id,
  trade_order_line_id: id,
  order_status: z.string().min(1),
  status_update_time: z.number(),
});

const reverseOrderSchema = z.object({
  reverse_order_id: id,
  reverse_order_line_id: id,
  reverse_status: z.string().min(1),
  status_update_time: z.number(),
});

const TRADE_ORDER = 0;
const REVERSE_ORDER = 10;

/** Reads a Lazada push body into its ADR 0007 dedupe key; throws if it has the wrong shape. */
export function parseLazadaPush(rawBody: Buffer): ParsedPush {
  const push = envelopeSchema.parse(JSON.parse(rawBody.toString('utf8')));

  if (push.message_type === TRADE_ORDER) {
    const data = tradeOrderSchema.parse(push.data);
    return {
      kind: 'ORDER',
      externalId: data.trade_order_id,
      dedupeKey: `0:${data.trade_order_line_id}:${data.order_status}:${data.status_update_time}`,
    };
  }
  if (push.message_type === REVERSE_ORDER) {
    const data = reverseOrderSchema.parse(push.data);
    return {
      kind: 'RETURN',
      externalId: data.reverse_order_id,
      dedupeKey: `10:${data.reverse_order_line_id}:${data.reverse_status}:${data.status_update_time}`,
    };
  }
  return {
    kind: 'OTHER',
    externalId: push.seller_id,
    dedupeKey: `${push.message_type}:${push.seller_id}:${push.timestamp}`,
  };
}
