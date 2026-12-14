# Profit starts from an estimate that the channel's own figures replace, and costs are recorded when money is spent

Profit per order is the sum of its settlement entries (ADR 0004). This decides who writes each entry and when. Each entry gets a `label`, a new nullable column, so every number says where it came from.

**Channel income.**

- Website: when order intake creates the order, the same transaction writes `CHANNEL_INCOME` = the order total (source `WEBSITE_PAYMENT`, final, "Website payment"). Payment is out of scope, so there is no gateway fee. The README states this.
- Shopee and Lazada: intake writes one estimate, `CHANNEL_INCOME` = the order total (the channel's source, not final, "Order total (estimate)"). The income is written in the transaction that creates the eSIMs, so an order not yet paid counts nothing, and an order with no entries is not final. A settlement sync later replaces all of the order's entries from that source (income, fees and buyer refunds) in one transaction, with what the adapter returns (ADR 0010). When the adapter has nothing yet, the estimate stays. When the marketplace first reports the order cancelled, the entries from that source that are not final are removed, as that money will not come; final ones stay, and what a later sync records stays too, however often the cancellation is seen again. Once every entry is final, the order is not synced again, with one exception: approving a marketplace refund queues one more sync (through the outbox), which replaces the figures even if they were final, as the refund changes what the platform pays. No sync, the admin one included, fetches a Lazada order over 179 days old: the adapter would get only part of its transactions, so the order keeps what it has.

**When settlements are fetched.** A repeating BullMQ job runs every 6 hours. It takes marketplace orders placed in the last 90 days that still have an entry that isn't final (Lazada's finance API looks back less than 180 days), and skips Shopee orders that are not `COMPLETED`, since Shopee has no escrow before that. `POST /admin/orders/:id/settlement/sync` runs it for one order.

**eSIM cost** is written in the provider webhook's transaction when a purchase is issued (ADR 0013): `-costUsd` in USD, source `PROVIDER_NET_PRICE`, final, "Provider net price". A late success on a refunded eSIM writes it too, because the money was spent. An eSIM never bought costs nothing. The existing unique index allows one cost per eSIM, so the second purchase of a flagged double purchase is not counted. A one-off backfill covers eSIMs issued before this change, and another gives orders already paid then the income intake would have written (none for cancelled marketplace orders).

**Refunds.** Website buyer refunds and provider credits are entries (ADR 0015). Shopee's escrow and Lazada's finance transactions already contain the marketplace buyer refunds, and splitting Shopee's out would depend on the undocumented sign of `seller_return_refund`. So for marketplace orders the breakdown shows each refund's `buyerRefundMyr` as an information line that is not added to the total ("Included in Shopee escrow" or "In Lazada finance"). While an order has only our estimate, which does not net the refund, the line says it is awaiting Shopee escrow or Lazada finance and is not in the estimate. An order with no figures from that source, as after a cancellation, says instead that there is no Shopee escrow, or no Lazada finance figures, for it.

**Reading profit.** Both endpoints are behind the admin guard.

- `GET /admin/orders/:id/profit` returns every entry as `{kind, label, source, currency, amount, amountMyr, isFinal}`, the refund information lines, totals per kind in MYR, and `profitMyr`. `isFinal` is true when every entry is final, no approved refund item for a bought eSIM still waits for its provider credit, and no money is still to move unrecorded: a website order waits until every eSIM is bought or refunded (a `FAILED` one awaits a retry or a refund; a refunded one with a purchase the provider accepted and has not reported on is still being bought). An order with no entries is not final, except a cancelled marketplace order, which is once none of its purchases is still running.
- `GET /admin/orders/profit?from&to&channel` lists the same per order, paginated, for the report and the admin UI; `from` and `to` are days in Malaysia time (ADR 0017), both included.

USD entries are converted at the order's `fxRateUsdMyr`, rounded half-up to 2 decimal places per entry, then summed (the rounding of ADR 0011).

## Considered Options

- No estimate, so a marketplace order shows no income until the platform settles: never wrong, but every recent order looks like a loss.
- Adding the channel's figures next to the estimate instead of replacing it: keeps history, but the order would count its income twice.
- Fetching settlements on each order push: sooner, but Shopee has no escrow before completion, and checking its release means scanning payout pages.
- Computing eSIM cost when profit is read, from issued eSIMs: no writes in the webhook, but the ledger would no longer hold every movement of money.
- Splitting Shopee buyer refunds out of escrow: shows them on their own line, but rests on a sign Shopee does not document.

## Consequences

A marketplace order's profit is an estimate for days or weeks, and says so. A unit that failed and was neither retried nor refunded keeps its estimated income, so profit is overstated until an admin acts (ADR 0013 lists those eSIMs). A double purchase's second cost is missing from profit; the eSIM is flagged for the provider. A platform that books a refund after the one extra sync is missed once the figures are final. Orders older than 90 days with figures that never became final stop syncing and need the admin sync. A refunded eSIM whose create call got no answer is not waited for, so its order can count as final until the webhook adds the cost. A webhook that never arrives for an accepted purchase leaves its order not final.
