# Inbound messages are deduplicated by a unique key in the database

Every inbound message (provider webhooks, Shopee/Lazada pushes, refund callbacks) is first inserted into one inbound event table, unique on (source, dedupe key); a duplicate fails the insert and is acknowledged without being processed again. A unique constraint, not a check-then-insert, so two copies arriving at once cannot both pass.

The provider sends no event id and retries order-created events every 5 s for up to 2 hours, so the dedupe keys are built from the payload:

- `eventType 1` (order created): `1:{idempotencyKey}`, one result per provider purchase.
- `eventType 4` (profile status): `4:{iccid}:{updateTime}`.
- `eventType 5` (order status): `5:{orderNo}:{orderStatus}:{statusChangeTime}`.
- Shopee and Lazada: the platform's own ids plus the status they report.
