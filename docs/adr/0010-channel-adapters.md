# Marketplace integrations are small capability interfaces that translate at the edge

Shopee and Lazada sit behind four small interfaces, registered per channel: `ListingPublisher` (create or update a listing, update prices), `OrderFeed` (verify and parse a push, fetch an order, mark it delivered), `SettlementFeed` (the money we actually received) and `ReturnFeed` (return and refund details). The website implements none of them: its orders arrive through our own endpoint, and "no publisher for this channel" is how a price change knows to push nothing. Each adapter turns platform shapes into ours at the boundary, so order, pricing, refund and profit code never reads a Shopee or Lazada format. Research notes are in `docs/research/`.

## The rules

1. **Platform ids.** A listing stores the platform's `item_id` and a variation its Shopee `model_id` or Lazada `sku_id`, nullable until first published and unique per channel.
2. **Seller SKU = provider `productCode`.** A provider product is sold at most once per channel (ADR 0001), so the code is already unique per shop, and an order line maps back to its variation by (channel, productCode); the stored platform id is the fallback.
3. **Fields we don't model** (category, brand, logistics, weight, package size, one product image) come from a validated per-channel config block with placeholder values; real values come from the seller's account.
4. **Tokens are refreshed lazily** inside a row lock on the shop's `ChannelCredential`, so two workers never spend a single-use Shopee refresh token twice. Expiries are read from each token response, never hard-coded, because Lazada's documented lifetimes contradict each other. Expiry-warning pushes are logged; re-authorization is manual.
5. **Orders** come back as the raw status plus a small normalised state (`AWAITING_PAYMENT`, `READY`, `CANCELLED`, `COMPLETED`) and lines of SKU, quantity, unit price and the platform's line ids. Lazada returns one item per unit, so its items are grouped into quantities. eSIMs are bought only for `READY`.
6. **Money is mapped to settlement kinds by the adapter.**
   - Shopee: `CHANNEL_INCOME` = `escrow_amount` + commission + service fee + transaction fee, plus a `FEE` entry for each of those three, so the entries sum to exactly `escrow_amount` while the main fees stay visible; the other ~35 escrow terms stay inside the income. Final once the payout appears in `get_escrow_list`.
   - Lazada: one entry per finance transaction by `fee_type`: Item Price Credit → `CHANNEL_INCOME`; Commission, Payment Fee and promotional charges → `FEE`; Reversal Item Price → `BUYER_REFUND`; an unknown code goes to `FEE` or `CHANNEL_INCOME` by its sign, labelled with its `fee_name`. Final when the transaction is paid. Reverse-order amounts arrive in cents and are converted.
7. **Delivery.** Lazada's digital-goods flow (`/order/digital/delivered`) is called after an eSIM is delivered. Shopee has no virtual-goods API, so `markDelivered` does nothing there.

## Considered Options

- One `ChannelAdapter` that every channel implements, the website with no-op methods: one type to inject, but empty methods hide which channels really publish, and a missed override silently does nothing.
- Raw platform data handed to the profit and refund slices: less adapter code, but Shopee's ~40-term escrow formula and Lazada's ~100 fee codes would leak into domain code.
- Shopee income as a single `CHANNEL_INCOME` of `escrow_amount`: exact and simplest, but the order's commission and fees disappear from the breakdown the brief asks to explain.
- A separate seller-SKU column with our own codes: more freedom of format, but a second id to keep unique when the provider's code already is.
- A scheduled job that refreshes tokens ahead of expiry: keeps calls fast, but needs its own lock and schedule, and Shopee's 4 h access token would make it the busiest job in the system for no gain at this scale.

## Consequences

The adapters are the only code that knows platform formats, and each is tested against a local HTTP server, with in-memory stub adapters (`CHANNEL_MODE=stub`) for every other slice. Shopee orders may never release escrow through the API alone, because there is no API to mark a virtual item delivered; a real shop needs Shopee's virtual-goods programme or manual shipping. Lazada's SellerSku length and character limits are undocumented, and the provider codes (28–38 characters) contain `/`, so a live shop may reject them.
