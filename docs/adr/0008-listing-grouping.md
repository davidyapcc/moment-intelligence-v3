# Listings come from one grouping rule, applied per channel

The 570 provider products arrive one by one; buyers see listings. The same rule builds the listings of every channel, fed only with that channel's listing limits, so the README can explain one idea and the tests can check it over the whole catalogue.

## The rule

1. **Grids.** Products are split by destination and type, and day passes further into top-tier day passes (Unlimited, or 100GB/Day in Hong Kong & Macau) and the rest. Each group is a grid of data values × day counts. Top-tier day passes get their own listings on every channel: buyers search for "unlimited", it reads as a different product, and on Shopee it costs only one extra listing.
2. **Blocks.** A listing is a block of its grid: a run of neighbouring data values × a run of neighbouring day counts, with a variation for every combination. Titles then describe exactly what is on offer, and buyers never meet an option they cannot pick.
3. **Fewest listings.** Each grid is cut, by straight cuts across the whole block, into the fewest blocks that pass the channel's listing limits. One variation always passes, so no product ever has to be dropped to fit. Ties go first to cuts along Days only (every listing keeps all its data values, and the buyer picks a trip length), then to the most even sizes (the smallest listing as large as possible), then to the earliest cut, so the result is deterministic.
4. **Prices for the 7× check** are the default MYR prices, rounded as sold. Because the default price is linear in cost, the check depends only on cost ratios, not on the markup or exchange rate.
5. **Tiers.** Tier 1 is Data, Tier 2 is Days, for both types. Values read `1GB/Day`, `Unlimited`, `100GB/Day`, `10GB`, `7 Days`. Titles follow `{Destination} eSIM {Day Pass|Data Plan} {data range}, {day range} Days`.
6. **Nothing is dropped.** All 570 products are listed on every channel. The one product that is never the better deal (China 1GB data plan, 5 days, costs more than 7 days) is flagged in the printed report for an admin to reprice; dropping it would leave a hole in its block and force another split.
7. **The grouping is set up once.** A pure function builds listings from products and listing limits; `listings:print` prints them without saving; `listings:generate` saves listings only for a channel that has none. A product the provider adds later becomes an unlisted product for an admin to place. Listings are never regrouped automatically (ADR 0006).
8. **Later price changes cannot break Shopee's 7×.** An override price that would push its Shopee listing past 7× is rejected with a clear error. A provider cost change that does so flags the listing for an admin.

## Listing limits

| Limit | Shopee MY | Lazada MY | Website |
|---|---|---|---|
| Tiers per listing | 2 | 2 | 2 (our choice) |
| Values per tier | 20 | 50 | none |
| Variations per listing | 50 | 60 | none |
| Highest ÷ lowest price | ≤ 7× | none | none |
| Tier name / value length | — | 15 / 20 characters | none |

The variation and price limits come from the brief. The others come from the platforms' documentation:

- Shopee's 7× rule is also in its own guide: the most expensive variation ÷ the cheapest may not exceed 7 for MY ([Stock & Price Management](https://open.shopee.com/developer-guide/223)). Lazada documents no price-gap rule; one third-party help page claims 7× for MY ([Zetpy](https://support.zetpy.com/doc/how-to-solve-lazada-sync-error-in-zetpy)), which we do not apply because neither the brief nor Lazada states it.
- Shopee deprecated `tier_variation` in `init_tier_variation` on 2025-09-12 in favour of `standardise_tier_variation`; the developer guides still show the old shape. The limits are unchanged.
- Shopee counts the full grid: init_tier_variation fails with "Count of 2-level variations combinations should be under 50" and with `error_tier_opt_too_many` past 20 values per tier, and variants are removed by deleting a whole value. One stale error text says "under 20 (50 for TW)"; the request parameters, the developer guide and the brief all say 50. Sources: [init_tier_variation](https://open.shopee.com/documents/v2/v2.product.init_tier_variation?module=89&type=1), [Variant management](https://open.shopee.com/developer-guide/219).
- Lazada lists SKUs one by one and has a remove-SKU function, so gaps look allowed but are not stated; its tier and value limits are in [Custom sales attributes](https://open.lazada.com/apps/doc/doc?nodeId=29614&docId=120259). Miravia, on the same platform, rejects incomplete grids: "SKU must fill in the full set of all sku dimension combinations" ([CreateProduct](https://open.miravia.com/apps/doc/api?path=%2Fproduct%2Fcreate)). Complete blocks are safe either way.

## Considered Options

- Rules written by hand per destination: reads well for five destinations, but cannot be tested as one idea and breaks when the catalogue changes.
- Grids with gaps: Shopee counts the whole grid anyway, Lazada's sister platform rejects them, and titles would promise options that do not exist.
- Top-tier day passes mixed with the rest: one listing fewer per destination on Lazada and the website, but Unlimited stops being findable as its own product, and the grids split on Shopee regardless.
- Fewest listings with no tie-break: produced a one-variation "100GB/Day, 1 Day" Shopee listing and a 30/60 Lazada split.
- Dropping Hong Kong & Macau's unusual day counts (11, 13, 14, …): matches the other destinations, but they are real trip lengths and the rule already handles them.
- Regrouping when a price changes: keeps every listing valid by construction, but changes what buyers see on Shopee and Lazada without anyone deciding to.

## Consequences

A trial run of this rule gives about 36 Shopee, 16 Lazada and 15 website listings; `listings:print` is the source of truth for the README table. Listings stay stable through markup, exchange-rate and override changes, at the cost of admin work when the provider adds products or a cost change breaks a Shopee listing.
