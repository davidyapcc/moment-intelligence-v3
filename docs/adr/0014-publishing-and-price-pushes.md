# Listings are published and priced through one serial queue per channel

Shopee and Lazada listings reach the platforms through the `ListingPublisher` (ADR 0010), driven by outbox messages (ADR 0003) on **one BullMQ queue per channel with concurrency 1**. Two jobs for one listing (a publish and a price push, or two pushes) therefore never overlap, and 52 marketplace listings stay well inside both platforms' rate limits.

- **Publishing** is queued by `listings:publish` or `POST /admin/listings/publish?channel=`: one message per Shopee/Lazada listing with no `externalItemId`. The seed runs the command after `listings:generate`; it only queues. A publish sends the listing with its current prices, stores the platform's item and SKU ids, and marks the variations `SYNCED` with `pushedPriceMyr`.
- **A price push** (ADR 0011's one message per listing) reads the current prices and sends them in the platform's batch call. For a listing not yet published it does nothing and leaves the variations `PENDING`: the publish will send current prices anyway.
- **Status** lives on the rows, not the outbox: `Listing.publishStatus` (`UNPUBLISHED`, `PENDING`, `PUBLISHED`, `FAILED`) with `publishError`, and `Variation.priceSyncStatus` with `priceSyncError` and `pushedPriceMyr`.
- **Retries**: retryable errors back off exponentially (8 attempts from 30 s); a permanent error or the last attempt sets `FAILED` with the error. `POST /admin/listings/:id/publish` and `POST /admin/listings/:id/push-prices` queue a listing again.
- **A create that fails partway** leaves an item on the platform that we have not stored. Shopee's client returns its id on the error, so the id is stored at once and the retry finishes the item. Lazada's client only names it in the message, so the listing becomes `FAILED`, and an admin links it by passing `externalItemId` to `POST /admin/listings/:id/publish` instead of creating a second item.
- **A flagged Shopee listing** (past 7× after a markup, rate or cost change, ADR 0011) is not sent: Shopee enforces the limit itself and would refuse it. Its variations become `FAILED` with "listing breaks Shopee's 7× limit", and fixing an override or clearing the flag queues it again.

## Considered Options

- Recovering a half-created item by searching the platform for our seller SKUs: needs a search call neither client has, and Lazada's search by SKU is not documented.
- Parallel jobs with a per-listing lock: faster, but holding a lock across a platform call is fragile, and the speed is not needed at this size.
- Pushing flagged listings anyway: matches "the business sees the price it set", but every push would fail at Shopee and retry for nothing.
- Status only on the outbox rows: one place to look, but ADR 0003 keeps the outbox as plumbing that can be drained or replayed.

## Consequences

A price change for an unpublished listing reaches the platform only when the listing is published. A Lazada item left half-created needs a person to link it. Throughput is one platform call at a time per channel, which a much larger catalogue would outgrow.
