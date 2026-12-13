import { z } from 'zod';
import type { ParsedPush } from '../channel-adapters.js';

// Shopee push envelope (docs/research/shopee-open-platform.md, Push).
const envelopeSchema = z.object({ code: z.number().int(), shop_id: z.number().int(), timestamp: z.number(), data: z.unknown() });

const orderStatusSchema = z.object({ ordersn: z.string().min(1), status: z.string().min(1), update_time: z.number() });

const returnUpdateSchema = z.object({
  return_sn: z.string().min(1),
  updated_values: z
    .array(z.object({ update_field: z.string(), new_value: z.union([z.string(), z.number()]), update_time: z.number() }))
    .min(1),
});

const ORDER_STATUS_PUSH = 3;
const RETURN_UPDATES_PUSH = 29;

/** Reads a Shopee push body into its ADR 0007 dedupe key; throws if it has the wrong shape. */
export function parseShopeePush(rawBody: Buffer): ParsedPush {
  const push = envelopeSchema.parse(JSON.parse(rawBody.toString('utf8')));

  if (push.code === ORDER_STATUS_PUSH) {
    const { ordersn, status, update_time } = orderStatusSchema.parse(push.data);
    return { kind: 'ORDER', externalId: ordersn, dedupeKey: `3:${ordersn}:${status}:${update_time}` };
  }
  if (push.code === RETURN_UPDATES_PUSH) {
    const { return_sn, updated_values } = returnUpdateSchema.parse(push.data);
    // ADR 0007 keys one update; a push carrying several joins them all so none is lost.
    const updates = updated_values.map((v) => `${v.update_field}:${v.new_value}:${v.update_time}`).join(',');
    return { kind: 'RETURN', externalId: return_sn, dedupeKey: `29:${return_sn}:${updates}` };
  }
  return { kind: 'OTHER', externalId: String(push.shop_id), dedupeKey: `${push.code}:${push.shop_id}:${push.timestamp}` };
}
