# Price changes are queued per listing, and a push reads the current prices

A variation's price is its override, or else its provider product's cost × markup × USD→MYR rate, rounded to 2 decimal places half-up in decimal arithmetic (ADR 0006: the default is never stored). Overrides are taken as entered: above 0, at most 2 decimal places. The brief's China example (17.28 – 113.88 MYR) is cost × 6 exactly, so this rounding reproduces it.

Whenever a Shopee or Lazada price may have changed (an override set or cleared, a markup or rate change, a provider cost change), pricing sets `priceSyncStatus = PENDING` on each affected variation and writes **one "listing prices changed" outbox message per listing**, carrying only the listing id, in the same transaction (ADR 0003). If that listing already has such a message pending, no second one is written. Website listings get no message, because the website has no `ListingPublisher` (ADR 0010). The push worker reads the listing's current prices when it runs and records what it sent on each variation.

## Rules around Shopee's 7× limit

- **Override set or cleared:** the listing row is locked (`SELECT … FOR UPDATE`), the listing is checked with the new price in place (`checkListing`, ADR 0008), and an override that breaks 7× is rejected with an error naming the listing and the allowed range. The lock stops two overrides that each pass alone from breaking the listing together.
- **Markup, rate or cost change:** the change is saved, and any Shopee listing it pushes past 7× gets a `flaggedReason`, and its prices are held, not pushed, until an admin fixes it: Shopee enforces 7× itself and would refuse them (ADR 0014). The admin response lists the flagged listings. Overrides are fixed in MYR while defaults move, so a store-wide change can break a mixed listing; rejecting the whole change for one listing would block the shop.

## Considered Options

- One message per variation carrying its new price: simplest to write, but a markup change queues about 1,140 messages, a retry can push a price that has since changed again, and the platforms' batch price calls (Shopee: one item, up to 50 models) would need regrouping in the worker.
- Rejecting a config change that breaks any Shopee listing: keeps every listing valid, but one mixed listing would stop the markup or rate from ever changing.
- Charm pricing (rounding to .90) or whole ringgit: friendlier prices, but they no longer match the brief's example and need explaining on every listing.
- Storing a "last pushed price" in pricing: pricing never reads it, so it belongs with the push code (DAV-12).

## Consequences

Pushes are idempotent and always send the latest price, at the cost of the worker reading prices instead of the message carrying them. After a store-wide change, a flagged Shopee listing keeps selling at its old prices until an admin acts on its flag.
