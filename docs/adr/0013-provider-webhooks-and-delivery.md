# Provider webhooks are handled inline, and each eSIM is delivered on its own, at least once

**Webhooks.** A provider webhook needs no outside call, so it is handled inside the request, in one transaction: insert the `InboundEvent` (ADR 0007), update the eSIM and its provider purchase, and write the delivery outbox message; then reply `{"code":"0000","msg":"success"}`, well inside the provider's 10 seconds. A duplicate hits the unique key and gets the same reply. An event for an `idempotencyKey`, ICCID or `orderNo` we don't know is logged and acknowledged. A bad signature gets an error reply, so the provider retries.

**Order created (`eventType 1`).** The event is matched to its provider purchase by `idempotencyKey`, which is saved before the create call (DAV-10), so an event that beats the create response still finds its purchase and fills in `orderNo`. A non-`0000` code fails the purchase and the eSIM, keeping the code and message. There is no automatic retry: `5044` (no card) and `4010` (low balance) would fail again until a person acts, so failed eSIMs are listed for an admin (`GET /admin/esims?status=FAILED`), who retries (ADR 0012) or refunds the buyer.

**A success that arrives late.** Money spent is always recorded: the ICCID and QR are stored on the purchase whatever the eSIM's state.

- From `PURCHASING`: the eSIM becomes `ISSUED` and is queued for delivery.
- From `REFUNDED`: nothing is delivered, and the eSIM is flagged so an admin asks the provider for credit.
- From a purchase we had marked failed: the eSIM is issued and delivered as normal, unless an admin retry already started a second purchase; then both are stored and the eSIM is flagged, because we may own two eSIMs. If that second purchase then fails, we own exactly the first one: it is issued and delivered, and the flag stays.

**Status events (`eventType 4` and `5`)** update only the mirrored `profileStatus` / `providerOrderStatus`, also on a refunded eSIM. Their retries can arrive out of order, so each field has its own timestamp (`profileStatusAt`, `providerOrderStatusAt`) and an event is applied only when it is newer.

**Delivery.** Each eSIM is delivered on its own as soon as it is issued, so one failed eSIM never holds back the rest of an order. The worker sends first and then marks the eSIM `DELIVERED` with a conditional update (`WHERE status = 'ISSUED'`): a crash in between can only resend the same QR, while marking first could lose a delivery the buyer paid for. By channel:

- Website: a stub email with the LPA string and QR, written to the log; the buyer can also see it at `GET /orders/:orderNo/esims?email=`.
- Lazada: the same stub message, then `OrderFeed.markDelivered` for that unit's `order_item_id`; a "already delivered" failure counts as success.
- Shopee: a stub "sent through Shopee chat" log line, since Shopee has no virtual-goods API (ADR 0010).

## Considered Options

- Queueing webhooks like marketplace pushes: one pattern for all inbound events, but a provider event needs no outside call, and inline handling makes storing the event and changing the eSIM one atomic step.
- Delivering an order once all its eSIMs are issued: one email per order, but a single `5044` would hold back eSIMs the buyer could already use.
- Marking `DELIVERED` before sending: never sends twice, but a crash after the mark loses the delivery for good.
- Retrying `5044` and `4010` automatically: less admin work when stock or balance returns by itself, but a balance only returns when someone tops it up, and blind retries would spend the provider's rate limit.
- One timestamp for both mirrored statuses: one column fewer, but a profile event and an order event carry different clocks.

## Consequences

A buyer may get the same QR email twice after a crash; it is the same eSIM, so nothing is bought twice. Marketplace buyers on Shopee only get their eSIM through a stubbed chat message until a real channel exists. Flagged eSIMs (refunded before issue, or two purchases) need an admin, and DAV-13 reads the mirrored statuses to tell "before activation" from "after use".
