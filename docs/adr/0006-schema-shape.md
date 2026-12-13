# Schema shape: what is stored, what is derived

The rules that shape the Prisma schema beyond ADRs 0001–0004, each with its reason.

- **One row per eSIM.** Each unit of an order item is bought, delivered and refunded on its own (an order of 3 can have 1 refunded), and the provider sells exactly one eSIM per call.
- **A variation stores only an override price; the default price is computed when read** from the provider product's cost, the markup and the USD→MYR rate. Changing the markup or rate then rewrites nothing and no stored default can go stale. Order items copy the unit price at sale, and each price push records the value it sent. How price changes are queued and rounded is in ADR 0011.
- **Pricing config is a single row.** Orders keep their own exchange rate and unit prices, so a history of the config would never be read.
- **Order status is derived, not stored,** from its eSIMs and refunds. With partial refunds a stored status drifts out of sync. Only the channel's raw status is kept, for reconciliation.
- **An eSIM's own state (pending, purchasing, issued, delivered, failed, refunded) is kept apart from the provider's order and profile statuses.** A late provider event can update what the provider reports but can never move a refunded eSIM back to active; refunds read the provider's statuses to tell "before activation" from "after use".
- **A refund covers one or more eSIMs of one order and holds the buyer refund; each refund item holds one eSIM's provider credit.** This matches how money moves: Shopee and Lazada send one request and one buyer amount for several units, while the provider credits per eSIM, and an admin records it later (null until then, zero allowed).
- **Money is `Decimal(12,2)` with the currency in the column name** (`netPriceUsd`, `unitPriceMyr`). Two currencies coexist, so the name says which, and decimals avoid float errors; the provider itself uses `Decimal(28,2)`.
- **Website buyers are guests** with a name and email on the order; order number plus email is enough to show the QR code and request a refund. The brief needs no accounts.
- **A provider product has a status (active or discontinued) and its current cost.** A cost change re-derives every non-overridden price and queues a push; a discontinued product stops taking orders and its variations are flagged for an admin. Listings are never regrouped automatically, because that changes what buyers see on Shopee and Lazada.
- **Marketplace tokens live in a channel credential table,** because Shopee and Lazada rotate access and refresh tokens on every refresh. App keys and secrets stay in environment variables.
