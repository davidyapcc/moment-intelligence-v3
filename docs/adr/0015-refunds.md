# Refunds follow the platform's latest state, cover named eSIMs, and take effect only when approved

**Lifecycle.** A refund keeps the schema's three states, `REQUESTED`, `APPROVED` and `REJECTED` (ADR 0006). "Provider credit recorded" is not a state: it is whether each refund item's `providerCreditUsd` is filled in. While a refund is `REQUESTED`, nothing changes for its eSIMs: delivery goes on, because most requests are approved quickly and holding delivery would punish buyers whose request is turned down. At `APPROVED` the items are frozen and each eSIM becomes `REFUNDED`. That stops its purchase job (a purchase already in flight ends through ADR 0013's late-success rule: stored, not delivered, flagged) and hides its QR from buyer reads. An approved refund ignores later platform state changes and logs them. `REJECTED` leaves the eSIMs as they were, and they can be refunded again.

**Which eSIMs a refund covers.**

- Lazada names each unit by its trade order line id; the eSIM is found through `OrderItem.externalLineIds`.
- Shopee names only the model and a quantity, so the least-used eSIMs are taken first: not yet issued or failed, then issued, then delivered but not installed, then the rest; ties by id. That gives the best chance of full provider credit. The picks are stable: a later fetch keeps the existing items and only a change in quantity adds or removes some, by the same rule.
- The website buyer names the eSIMs.

**Marketplace returns.** A return push carries only the return id, so it follows the order-push path (ADR 0012): the stored `InboundEvent` becomes a job that calls `ReturnFeed.fetchReturn` and upserts the refund by (channel, external refund id). Acting on the fetched state makes push order and duplicates harmless. While `REQUESTED`, the items follow the platform's latest lines, so a Lazada unit that gets rejected drops out. If the order is not stored yet, the job fails and retries with backoff, since the order poll usually brings it in; once retries run out the error stays on the event. A return whose quantity or SKU cannot be matched creates no refund: the error is recorded and logged loudly, never guessed. If it would match but for units a still-`REQUESTED` return holds, the job retries, since that return may yet be rejected. There is no poll for returns; `POST /admin/refunds/sync {channel, externalRefundId}` fetches one by hand.

**Shopee cancellations after `READY`** carry no `return_sn`. Order intake catches them in the transaction that sees an order with eSIMs arrive `CANCELLED`, and records an approved refund of every eSIM not yet refunded, with external id `CANCEL-{order_sn}` and the sum of their `unitPriceMyr`. eSIMs a still-`REQUESTED` return holds are moved into it, since the whole order was refunded, and a return left with none becomes `REJECTED`. Only Shopee takes this path: Lazada cancellations also arrive as reverse orders, and would otherwise be refunded twice.

**Website refunds.** `POST /orders/:orderNo/refunds {email, esimIds}` creates a `REQUESTED` refund. A wrong email, unknown order or an eSIM not in the order all get the same 404, so nothing leaks; an eSIM already refunded or in a live refund gets 409; an empty list gets 400. An admin approves or rejects it (`/admin/refunds/:id/approve|reject`). Approval sets `buyerRefundMyr`: by default the eSIMs' unit prices, lower for refunds after use, never above what the buyer paid for those eSIMs. Only website refunds are decided this way; a marketplace refund follows its platform, and these routes answer 409 for it.

**Money.** At approval the website writes its `BUYER_REFUND` entry (source `WEBSITE_PAYMENT`, final). Marketplace buyer refunds come from the settlement feed (ADR 0010), so they are never counted twice. An admin records the provider credit with `PUT /admin/refund-items/:id/provider-credit {creditUsd}`, only on approved refunds and eSIMs that were bought (409 otherwise), with `0 ≤ credit ≤ costUsd`. A correction updates the eSIM's single `PROVIDER_CREDIT` entry (USD, source `ADMIN`, final). Only eSIMs with an ICCID, meaning they were actually bought, await credit; one that a late success fills in later appears there by itself, already flagged. `GET /admin/refunds?status=&awaitingCredit=true` lists refunds with a usage label (`NOT_INSTALLED`, `IN_USE` or `UNKNOWN`) read from the mirrored provider statuses; nothing new is stored for it.

## Considered Options

- Holding delivery while a refund is `REQUESTED`: no QR goes out for a refund that is later approved, but buyers whose request is rejected wait for nothing.
- Picking Shopee eSIMs by id: simpler, but it may refund an installed eSIM while an unused one stays live, losing provider credit.
- Re-picking Shopee eSIMs on every fetch: always the least-used, but items could swap under an admin between two fetches.
- Polling returns like orders: closes the lost-push gap, but needs a list call in both adapters and spends their rate limits.
- Writing marketplace `BUYER_REFUND` entries from the return: available sooner, but the settlement feed reports the same money and the two would double count.
- Calling the provider's `order/terminate` on approval: stops a refunded eSIM that is in use, but only some card types support it, and recording the outcome needs new columns. Left as a next step.

## Consequences

A return whose push is lost is not seen until an admin syncs it. A refund approved between the delivery worker's status check and its send still delivers that QR once; closing the gap would hold a row lock across an outside call, and the eSIM is hidden everywhere afterwards. Refunded eSIMs that were in use keep working until they expire. Settlements should write `ESIM_COST` only for eSIMs that were bought.
