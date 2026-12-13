# Inbound messages are deduplicated by a unique key in the database

Every inbound message (provider webhooks, Shopee/Lazada pushes, refund callbacks) is first inserted into one inbound event table, unique on (source, dedupe key); a duplicate fails the insert and is acknowledged without being processed again. A unique constraint, not a check-then-insert, so two copies arriving at once cannot both pass.

The provider sends no event id and retries order-created events every 5 s for up to 2 hours, so the dedupe keys are built from the payload:

- `eventType 1` (order created): `1:{idempotencyKey}`, one result per provider purchase.
- `eventType 4` (profile status): `4:{iccid}:{updateTime}`.
- `eventType 5` (order status): `5:{orderNo}:{orderStatus}:{statusChangeTime}`.
- Shopee and Lazada: the platform's own ids plus the status they report. Both retry and may repeat or reorder pushes, and neither sends an event id:
  - Shopee order status (code 3): `3:{ordersn}:{status}:{update_time}`.
  - Shopee return update (code 29): `29:{return_sn}:{update_field}:{new_value}:{update_time}`. A push carrying several updates joins each `{update_field}:{new_value}:{update_time}` with `,`, so none is lost.
  - Lazada trade order (type 0): `0:{trade_order_line_id}:{order_status}:{status_update_time}`.
  - Lazada reverse order (type 10): `10:{reverse_order_line_id}:{reverse_status}:{status_update_time}`.

A push's signature is checked against its raw body and, for Shopee, the callback URL as registered in config, never one rebuilt from the request, which a proxy would change.
