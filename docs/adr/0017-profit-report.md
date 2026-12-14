# The profit report splits order money by sale value, groups by destination, and buckets by Malaysian day

The analytical report is profit by day × channel × destination, with the refund rate alongside. It is built from the settlement ledger (ADR 0004, 0016), so it shows what the business earns after refunds and provider credit, the brief's hardest numbers to get right.

- **Destination** is the product's `countryGroup` as stored (`HK|MO`, or a whole region). A regional plan is not spread across its countries, which would mean inventing a split.
- **Day** is the order's `placedAt` in Malaysia time (UTC+8), where the business and its buyers are. Settlements and refunds that arrive later count toward the day the order was placed, so a day's figure moves until its orders settle.
- **A website buyer refund** names its eSIMs, so it is split across those eSIMs' items alone, by sale value.
- **The rest of the money for the whole order** (channel income, fees, marketplace buyer refunds) is split across the order's items in proportion to each item's sale value (`unitPriceMyr × quantity`); any rounding remainder goes to the largest item. Each kind of money is split on its own, so every column of the report adds up. Entries for one eSIM (cost, provider credit) go to that eSIM's destination.
- **Refund rate** is refunded eSIMs that were bought ÷ eSIMs bought, for the orders in the row.
- **Estimates are included.** Each row counts its orders whose figures aren't final yet, so a reader sees how firm the number is.
- **An order never paid** (no entry and no eSIM) is in no row: nothing was earned or spent.

The report is read at `GET /admin/reports/profit?from&to&channel` (admin guard) and printed by `pnpm report:profit`. Both sum DAV-14's per-order profit in code, so the conversion and rounding of ADR 0016 live in one place.

## Considered Options

- Best-selling products or refund rate alone: simpler, but they skip the ledger and the refund money, which the brief weighs most.
- Splitting regional plans across countries: a per-country view, but the split would be made up.
- Bucketing by UTC day: no time zone handling, but an evening order in Malaysia would land on the next day.
- Bucketing by settlement date: matches cash flow, but a refund weeks later would move profit away from the sale it belongs to.
- Aggregating in SQL: faster at volume, but it would repeat ADR 0016's conversion and rounding. Marked as a shortcut to move later.

## Consequences

Recent rows are mostly estimates until marketplaces settle. A day's profit changes after the day ends. An order mixing destinations shows estimated shares of its income per destination, not amounts the platform reported for each. A marketplace's buyer refund is shared the same way, as its figures do not say which unit it was for, so part of it lands on destinations whose eSIMs were not refunded.
