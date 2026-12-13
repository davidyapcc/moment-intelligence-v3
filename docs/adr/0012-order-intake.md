# Marketplace orders arrive by push and by polling, and eSIMs are bought only once an order is ready

Shopee and Lazada orders reach us two ways, and both end in the same handler:

- **Push (main path).** The endpoint checks the signature over the raw body, inserts the `InboundEvent` (ADR 0007) and one outbox message in a single transaction, and answers at once: an empty 2xx for Shopee, 200 for Lazada. A worker then fetches the order through the channel's `OrderFeed` and processes it. A duplicate push hits the unique key and still gets 200; a bad signature gets 401 and stores nothing.
- **Polling (backstop).** A BullMQ repeatable job every 10 minutes asks each channel for orders updated in the last hour (`OrderFeed.listUpdatedOrders`, backed by Shopee `get_order_list` and Lazada `/orders/get`) and sends each one through the same handler, without an `InboundEvent`: the order's own uniqueness and state checks make reprocessing safe.

The handler stores an order the first time it sees it, keyed on (channel, external order id), and updates its raw `channelStatus` afterwards. **eSIMs and their outbox messages are created in the transaction that first sees the order `READY`** (ADR 0010's normalised state), and only if it has none yet. An order cancelled before that never buys anything; a cancellation after it is a refund (DAV-13).

If an order line carries a seller SKU that matches no variation on that channel, the order is **not stored**: the error goes on the `InboundEvent` (or the poll job's log) and nothing is bought. An admin fixes the cause, and the next push or poll picks the order up: each poll also retries every pushed order whose `InboundEvent` still has an error, however old.

Website orders come from our own `POST` endpoint with the website's own order number as the external id. A repeat with the same number and body returns the existing order (200; the first returns 201), and a repeat with a different body gets 409. Payment is out of scope, so a website order is `READY` at once.

Each eSIM's `channelOrderNo` for the provider is `{WEB|SHP|LZD}-{externalOrderId}-{n}`, with n from 1 to the order's unit count: readable, rebuildable from the order alone, and within the provider's 100 characters.

## Considered Options

- Push only: the least code, but Shopee drops pushes for good while a subscription is disabled, and Lazada stops pushing to apps that fail often; a missed order would never be fulfilled.
- Polling only: simple and complete, but orders wait up to a full interval, and both platforms ask apps to use pushes.
- Processing the order inside the push request: one step fewer, but Lazada's 500 ms deadline leaves no room for a platform call, and a slow fetch would turn into retried pushes.
- Buying as soon as an order appears: faster delivery, but an unpaid order may never be paid, and an eSIM bought for it is money spent.
- Storing an order with an unknown SKU and skipping that line: keeps the rest moving, but `OrderItem` needs a variation, and a half-recorded order hides money still owed.

## Consequences

An order can be up to 10 minutes late when its push is lost. The poll job leans on the platforms' list APIs, so their rate limits bound how often it can run. A wrong seller SKU stops a whole order until an admin acts, which is loud by design. Admins can retry an eSIM whose provider purchase failed for good (`POST /admin/esims/:id/retry`), which starts a new provider purchase as ADR 0002 allows; what the buyer is told is a refund matter (DAV-13).
