# eSIM channel management (v3)

Lists, prices, sells, delivers and refunds travel eSIMs on the website, Shopee and Lazada, buying each eSIM from an upstream provider one at a time. There are no live credentials, so the provider and both marketplaces have in-memory stubs beside their real clients.

See every scenario run in one command, after [setup](#4-start-from-a-clean-machine): `pnpm demo`.

1. [Framework, database and libraries](#1-framework-database-and-libraries)
2. [Database structure](#2-database-structure)
3. [Listing grouping](#3-listing-grouping)
4. [Start from a clean machine](#4-start-from-a-clean-machine)
5. [Tests](#5-tests)
6. [Assumptions](#6-assumptions)
7. [Next steps](#7-next-steps)

How each flow works: [orders](#orders), [refunds](#refunds), [profit](#profit), [the report](#report).

Domain language: [CONTEXT.md](CONTEXT.md). Decisions and their alternatives: [docs/adr/](docs/adr/).

| Path | What |
| --- | --- |
| `apps/api` | NestJS 12 API: Prisma 7 (pg adapter) on Postgres, BullMQ on Redis, zod-validated config |
| `apps/admin` | Next.js back-office over the API's admin routes ([ADR 0018](docs/adr/0018-admin-app.md)) |
| `packages/contracts` | zod request schemas the API and the admin share |
| `docker-compose.yml` | Postgres (`esim` and `esim_test` databases) and Redis; the API under the `full` profile |

## 1. Framework, database and libraries

TypeScript on the team's own kind of stack, each piece picked for what this domain needs ([ADR 0005](docs/adr/0005-stack.md) has the alternatives).

| Choice | Why |
| --- | --- |
| **NestJS 12** | Modules map onto the slices (catalogue, listings, pricing, channels, orders, provider, refunds, profit), and dependency injection swaps the provider and Shopee/Lazada for stubs, which matters with no live credentials. |
| **Postgres 17** | Real `Decimal` and enums, partial unique indexes (at most one live provider purchase per eSIM, one cost per eSIM) and `FOR UPDATE SKIP LOCKED`. Idempotency rests on these constraints, not on checks in code. |
| **Prisma 7** | Required by the brief; the current major version, with the `pg` driver adapter. CHECK constraints it cannot express are written into the migrations. |
| **BullMQ on Redis**, behind an outbox | Retries, backoff and concurrency for buying, delivering, publishing and syncing. Work is written to an outbox table in the same transaction as its cause, so a crash cannot lose it ([ADR 0003](docs/adr/0003-outbox-then-queue.md)). |
| **Next.js** (admin) | The usual NestJS back-office pairing; server components and Server Actions keep the admin key out of the browser ([ADR 0018](docs/adr/0018-admin-app.md)). |
| **zod 4** | One way to validate everything untrusted: request bodies, environment, catalogue, provider webhooks and marketplace payloads. |
| **Vitest + supertest** | Tests run against a real Postgres and Redis: a mocked database would prove nothing about idempotency or refunds. |
| **pnpm workspace, Docker Compose** | One command for the databases; the API has its own Dockerfile. |

## 2. Database structure

[`apps/api/prisma/schema.prisma`](apps/api/prisma/schema.prisma), in the terms of [CONTEXT.md](CONTEXT.md). Key columns only:

```mermaid
erDiagram
  ProviderProduct ||--o{ Variation : "sold as (once per channel)"
  Listing ||--|{ Variation : groups
  Variation ||--o{ OrderItem : "bought as"
  Order ||--|{ OrderItem : contains
  OrderItem ||--o{ Esim : "one per unit, once paid"
  Esim ||--o{ ProviderPurchase : "at most one live"
  Order ||--o{ Refund : has
  Refund ||--|{ RefundItem : covers
  Esim ||--o{ RefundItem : "refunded at most once"
  Order ||--o{ SettlementEntry : "money in and out"
  Esim |o--o{ SettlementEntry : "cost and credit"

  ProviderProduct {
    string productCode UK
    string countryGroup
    enum type "day pass or data plan"
    decimal netPriceUsd
  }
  Listing {
    enum channel
    string[] tierNames "up to 2"
    enum publishStatus
    string externalItemId "platform id"
  }
  Variation {
    enum channel UK "unique with providerProductId"
    string[] tierValues
    decimal overridePriceMyr "null = default price"
    decimal pushedPriceMyr
  }
  Order {
    enum channel UK "unique with externalOrderId"
    string externalOrderId UK
    decimal fxRateUsdMyr "snapshot"
    datetime placedAt
  }
  OrderItem {
    int quantity
    decimal unitPriceMyr "price at sale"
    string[] externalLineIds "Lazada, one per unit"
  }
  Esim {
    enum status "our state"
    string iccid UK
    string lpaString "QR content"
    decimal costUsd
    string profileStatus "provider's view"
  }
  ProviderPurchase {
    string idempotencyKey UK
    string orderNo UK
    enum status
  }
  Refund {
    enum channel UK "unique with externalRefundId"
    enum status
    decimal buyerRefundMyr
  }
  RefundItem {
    enum status "copied from Refund"
    decimal providerCreditUsd "null until recorded"
  }
  SettlementEntry {
    enum kind
    decimal amount "signed"
    enum currency
    enum source
    boolean isFinal
  }
```

Standalone: `PricingConfig` (one row), `InboundEvent`, `OutboxMessage`, `ChannelCredential`.

### Why it is shaped this way

- **Catalogue and listings.** A `ProviderProduct` is one provider catalogue item (`productCode` unique) with its current `netPriceUsd` and an `ACTIVE`/`DISCONTINUED` status. A `Listing` belongs to one channel and names up to two tiers; each `Variation` picks one tier value per tier (unique per listing) and maps to one provider product. A variation stores its listing's channel, so that (channel, provider product) can be unique, and a composite foreign key keeps that channel equal to the listing's ([ADR 0001](docs/adr/0001-listing-belongs-to-one-channel.md)). `flaggedReason` marks a listing a cost change pushed past its channel's limits ([ADR 0008](docs/adr/0008-listing-grouping.md)).
- **Prices.** Only `overridePriceMyr` is stored. The default price is worked out from `netPriceUsd x markup x fxRateUsdMyr`, which live in the one-row `PricingConfig` (1.5 and 4.00, inserted by the migration). Orders copy `unitPriceMyr` and `fxRateUsdMyr`, so later changes never rewrite them ([ADR 0006](docs/adr/0006-schema-shape.md)).
- **Orders.** An `Order` is unique on (channel, external order id), so the same order arriving twice fails. It stores the channel's raw status but no status of its own: that is derived from its eSIMs and refunds.
- **eSIMs and provider purchases.** Each unit of an order item is an `Esim` with our own state (`PENDING` to `DELIVERED`, `FAILED` or `REFUNDED`), kept apart from the provider's order and profile statuses. Each request to the provider is a `ProviderPurchase` with a unique idempotency key, `orderNo` and `channelOrderNo`. A partial unique index allows only one purchase per eSIM that is not `FAILED`, so a retry after a failure gets a new row and key ([ADR 0002](docs/adr/0002-provider-purchase-separate-from-esim.md)).
- **Refunds.** A `Refund` (unique on channel + external refund id) holds the buyer refund for one order. Each `RefundItem` covers one eSIM and its provider credit (null until an admin records it, zero allowed). The refund's status is copied onto its items by a cascading foreign key, so a partial unique index on items that are not `REJECTED` stops an eSIM being refunded twice, while a rejected request can still be made again.
- **Money.** Money columns are `Decimal(12,2)` with the currency in the name. `SettlementEntry` is the ledger profit is summed from ([ADR 0004](docs/adr/0004-profit-from-settlement-ledger.md)). Its `amount` is signed (money in `>= 0`, money out `<= 0`, enforced by a CHECK on its `kind`) and its `currency` column says which (USD for eSIM costs and provider credits, MYR for the rest, also a CHECK), so profit is the sum with USD entries converted at the order's rate. Partial unique indexes allow only one `ESIM_COST` and one `PROVIDER_CREDIT` entry per eSIM, so a retried job cannot count a cost twice, nor a repeated recording a credit.
- **Plumbing.** `InboundEvent` is unique on (source, dedupe key), so a repeated webhook fails its insert ([ADR 0007](docs/adr/0007-inbound-event-dedupe.md)). `OutboxMessage` holds async work written in the same transaction as its cause ([ADR 0003](docs/adr/0003-outbox-then-queue.md)). `ChannelCredential` keeps each marketplace shop's rotating tokens.

CHECK constraints (quantities, signs, currencies, at most two tiers, one data allowance per product, the single pricing row) are written by hand at the end of the migration, since Prisma cannot express them.

Order status is not stored: it follows from the eSIMs and refunds, so a partial refund cannot leave it stale ([ADR 0006](docs/adr/0006-schema-shape.md)). An eSIM's own state is kept apart from the provider's statuses, so a late provider event can never bring a refunded eSIM back.

## 3. Listing grouping

The 570 provider products are grouped into listings by one rule for every channel ([ADR 0008](docs/adr/0008-listing-grouping.md)); only the channel's listing limits change. The rule is the pure function `groupListings(products, limits, pricing)` in `apps/api/src/listings/group-listings.ts`, with the limits in `listing-limits.ts`.

1. **Grids.** Products are split by destination and type (day pass, data plan), and top-tier day passes (Unlimited, or 100GB/Day for Hong Kong & Macau) get a grid of their own: 15 grids of data values × day counts. Top-tier passes never share a listing with the rest, so "unlimited" is findable as its own product.
2. **Complete blocks.** A listing is a run of neighbouring data values × a run of neighbouring day counts with a variation for every combination, so the title says exactly what is on offer and no buyer meets an option they cannot pick. Tier 1 is Data (`1GB/Day`, `Unlimited`, `10GB`), tier 2 is Days (`1 Day`, `7 Days`).
3. **Fewest listings.** Each grid is cut by straight cuts into the fewest blocks that pass the limits: a guillotine DP over every sub-block (at most 2,790 per grid; the whole catalogue groups in well under a second). Ties go to cuts along Days only (every listing keeps all its data values and the buyer picks a trip length), then to the most even sizes (the smallest listing as large as possible), then to the earliest cut, so the result is deterministic.
4. **7× on Shopee** is checked on default prices rounded to the cent. The default price is linear in cost, so the cuts depend on cost ratios, not on the markup or exchange rate.
5. **Nothing is dropped.** Any single product passes every limit, so all 570 are listed on every channel. A product a longer plan with the same data beats on price is flagged for an admin instead (only the China 1GB data plan for 5 days).

**How each limit is met** ([ADR 0008](docs/adr/0008-listing-grouping.md)); `checkListing` verifies every generated listing over the whole catalogue in `group-listings.catalogue.spec.ts`.

| Limit | Shopee MY | Lazada MY | Website |
|---|---|---|---|
| Tiers per listing | 2 | 2 | 2 (our choice) |
| Values per tier | 20 | 50 | none |
| Variations per listing | 50 | 60 | none |
| Highest ÷ lowest price | ≤ 7× | none | none |
| Tier name / value length | — | 15 / 20 characters | none |

Shopee needs the most listings because 7× binds: data plans split into 1-5GB and 10-50GB, and day passes into trip-length bands. Lazada only splits Hong Kong & Macau's 90-variation day-pass grid (60 at most) into two 45s; the website keeps one listing per grid.

```bash
pnpm listings:print      # the tables below, from the active products in DATABASE_URL; saves nothing
pnpm listings:generate   # saves listings and variations for each channel that has none (pnpm db:seed runs it too)
```

Listings are set up once and never regrouped ([ADR 0006](docs/adr/0006-schema-shape.md)): a product the provider adds later stays unlisted; `findUnlistedProducts` finds it, but no admin route or screen places it yet. `checkListing(listing, prices, limits)` returns every limit a listing breaks; pricing uses it to reject a Shopee override price past 7×. Platform ids stay empty until the listing is [published](#publishing-and-price-pushes).

570 active provider products. Prices are default prices: netPriceUsd × markup 1.5 × 4 MYR per USD, rounded to the cent.

### SHOPEE: 36 listings

Limits: 20 values per tier, 50 variations, highest ÷ lowest price ≤ 7×.

| # | Title | Data | Days | Variations | Price (MYR) | Highest ÷ lowest |
|---|---|---|---|---|---|---|
| 1 | China eSIM Data Plan 1-5GB, 3-30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.32–31.44 | 4.30× |
| 2 | China eSIM Data Plan 10-50GB, 3-30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92–230.40 | 5.25× |
| 3 | China eSIM Day Pass 1-3GB/Day, 1-4 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4 | 12 | 6.60–39.72 | 6.02× |
| 4 | China eSIM Day Pass 1-3GB/Day, 5-9 Days | 1GB/Day, 2GB/Day, 3GB/Day | 5, 6, 7, 8, 9 | 15 | 21.12–85.44 | 4.05× |
| 5 | China eSIM Day Pass 1-3GB/Day, 10-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 10, 12, 15, 20, 25, 30 | 18 | 39.72–276.00 | 6.95× |
| 6 | China eSIM Day Pass Unlimited, 1-7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 20.52–122.88 | 5.99× |
| 7 | China eSIM Day Pass Unlimited, 8-30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 140.40–526.56 | 3.75× |
| 8 | Hong Kong & Macau eSIM Data Plan 1-5GB, 3-30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 5.16–26.88 | 5.21× |
| 9 | Hong Kong & Macau eSIM Data Plan 10-50GB, 3-30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.00–165.48 | 5.52× |
| 10 | Hong Kong & Macau eSIM Day Pass 1-3GB/Day, 1-6 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6 | 18 | 6.72–46.56 | 6.93× |
| 11 | Hong Kong & Macau eSIM Day Pass 1-3GB/Day, 7-18 Days | 1GB/Day, 2GB/Day, 3GB/Day | 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18 | 36 | 22.44–135.00 | 6.02× |
| 12 | Hong Kong & Macau eSIM Day Pass 1-3GB/Day, 19-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 36 | 58.92–225.00 | 3.82× |
| 13 | Hong Kong & Macau eSIM Day Pass 100GB/Day, 1-8 Days | 100GB/Day | 1, 2, 3, 4, 5, 6, 7, 8 | 8 | 16.08–102.60 | 6.38× |
| 14 | Hong Kong & Macau eSIM Day Pass 100GB/Day, 9-19 Days | 100GB/Day | 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19 | 11 | 115.44–236.88 | 2.05× |
| 15 | Hong Kong & Macau eSIM Day Pass 100GB/Day, 20-30 Days | 100GB/Day | 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 11 | 249.36–372.36 | 1.49× |
| 16 | Singapore eSIM Data Plan 1-5GB, 3-30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 8.88–27.00 | 3.04× |
| 17 | Singapore eSIM Data Plan 10-50GB, 3-30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.96–176.88 | 5.71× |
| 18 | Singapore eSIM Day Pass 1-3GB/Day, 1-3 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3 | 9 | 4.68–25.08 | 5.36× |
| 19 | Singapore eSIM Day Pass 1-3GB/Day, 4-9 Days | 1GB/Day, 2GB/Day, 3GB/Day | 4, 5, 6, 7, 8, 9 | 18 | 15.36–72.96 | 4.75× |
| 20 | Singapore eSIM Day Pass 1-3GB/Day, 10-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 10, 12, 15, 20, 25, 30 | 18 | 34.44–235.80 | 6.85× |
| 21 | Singapore eSIM Day Pass Unlimited, 1-7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 16.20–86.04 | 5.31× |
| 22 | Singapore eSIM Day Pass Unlimited, 8-30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 98.28–368.52 | 3.75× |
| 23 | Thailand eSIM Data Plan 1-5GB, 3-30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 8.88–27.00 | 3.04× |
| 24 | Thailand eSIM Data Plan 10-50GB, 3-30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.96–176.88 | 5.71× |
| 25 | Thailand eSIM Day Pass 1-3GB/Day, 1-3 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3 | 9 | 4.68–25.08 | 5.36× |
| 26 | Thailand eSIM Day Pass 1-3GB/Day, 4-9 Days | 1GB/Day, 2GB/Day, 3GB/Day | 4, 5, 6, 7, 8, 9 | 18 | 15.36–72.96 | 4.75× |
| 27 | Thailand eSIM Day Pass 1-3GB/Day, 10-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 10, 12, 15, 20, 25, 30 | 18 | 34.44–235.80 | 6.85× |
| 28 | Thailand eSIM Day Pass Unlimited, 1-7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 16.20–86.04 | 5.31× |
| 29 | Thailand eSIM Day Pass Unlimited, 8-30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 98.28–368.52 | 3.75× |
| 30 | Vietnam eSIM Data Plan 1-5GB, 3-30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.56–37.92 | 5.02× |
| 31 | Vietnam eSIM Data Plan 10-50GB, 3-30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92–246.36 | 5.61× |
| 32 | Vietnam eSIM Day Pass 1-3GB/Day, 1-4 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4 | 12 | 7.20–42.48 | 5.90× |
| 33 | Vietnam eSIM Day Pass 1-3GB/Day, 5-9 Days | 1GB/Day, 2GB/Day, 3GB/Day | 5, 6, 7, 8, 9 | 15 | 23.16–92.04 | 3.97× |
| 34 | Vietnam eSIM Day Pass 1-3GB/Day, 10-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 10, 12, 15, 20, 25, 30 | 18 | 44.76–306.96 | 6.86× |
| 35 | Vietnam eSIM Day Pass Unlimited, 1-7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 26.52–119.40 | 4.50× |
| 36 | Vietnam eSIM Day Pass Unlimited, 8-30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 136.44–482.04 | 3.53× |

<details>
<summary><b>LAZADA: 16 listings</b></summary>

Limits: 50 values per tier, 60 variations, no price-ratio limit.

| # | Title | Data | Days | Variations | Price (MYR) | Highest ÷ lowest |
|---|---|---|---|---|---|---|
| 1 | China eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32–230.40 | 31.48× |
| 2 | China eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 6.60–276.00 | 41.82× |
| 3 | China eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 20.52–526.56 | 25.66× |
| 4 | Hong Kong & Macau eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16–165.48 | 32.07× |
| 5 | Hong Kong & Macau eSIM Day Pass 1-3GB/Day, 1-15 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 | 45 | 6.72–114.84 | 17.09× |
| 6 | Hong Kong & Macau eSIM Day Pass 1-3GB/Day, 16-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 45 | 49.68–225.00 | 4.53× |
| 7 | Hong Kong & Macau eSIM Day Pass 100GB/Day, 1-30 Days | 100GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 30 | 16.08–372.36 | 23.16× |
| 8 | Singapore eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88–176.88 | 19.92× |
| 9 | Singapore eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 4.68–235.80 | 50.38× |
| 10 | Singapore eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 16.20–368.52 | 22.75× |
| 11 | Thailand eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88–176.88 | 19.92× |
| 12 | Thailand eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 4.68–235.80 | 50.38× |
| 13 | Thailand eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 16.20–368.52 | 22.75× |
| 14 | Vietnam eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56–246.36 | 32.59× |
| 15 | Vietnam eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 7.20–306.96 | 42.63× |
| 16 | Vietnam eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 26.52–482.04 | 18.18× |

</details>

<details>
<summary><b>WEBSITE: 15 listings</b></summary>

Limits: no values per tier limit, no variations limit, no price-ratio limit.

| # | Title | Data | Days | Variations | Price (MYR) | Highest ÷ lowest |
|---|---|---|---|---|---|---|
| 1 | China eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32–230.40 | 31.48× |
| 2 | China eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 6.60–276.00 | 41.82× |
| 3 | China eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 20.52–526.56 | 25.66× |
| 4 | Hong Kong & Macau eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16–165.48 | 32.07× |
| 5 | Hong Kong & Macau eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 90 | 6.72–225.00 | 33.48× |
| 6 | Hong Kong & Macau eSIM Day Pass 100GB/Day, 1-30 Days | 100GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 30 | 16.08–372.36 | 23.16× |
| 7 | Singapore eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88–176.88 | 19.92× |
| 8 | Singapore eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 4.68–235.80 | 50.38× |
| 9 | Singapore eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 16.20–368.52 | 22.75× |
| 10 | Thailand eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88–176.88 | 19.92× |
| 11 | Thailand eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 4.68–235.80 | 50.38× |
| 12 | Thailand eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 16.20–368.52 | 22.75× |
| 13 | Vietnam eSIM Data Plan 1-50GB, 3-30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56–246.36 | 32.59× |
| 14 | Vietnam eSIM Day Pass 1-3GB/Day, 1-30 Days | 1GB/Day, 2GB/Day, 3GB/Day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 7.20–306.96 | 42.63× |
| 15 | Vietnam eSIM Day Pass Unlimited, 1-30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 26.52–482.04 | 18.18× |

</details>

### Flagged products (listed on every channel; an admin should reprice)

- `A-0047-ES-AU-MQ-T-K7-5D/60D-1GB`: China Data Plan 1GB, 5 Days costs MYR 8.76, more than 7 Days at MYR 8.40

## 4. Start from a clean machine

Needs:

- Node 22.12 or newer (`.nvmrc` selects 22; Prisma will not install on an older 22). On 26 the install works but Prisma prints a version warning.
- pnpm 12: `npm install -g pnpm@12.15.0`.
- Docker with Compose, running.
- Free ports 3000 (API), 3001 (admin), 5435 (Postgres) and 6380 (Redis).

From the repository root:

```bash
cp .env.example .env
```

```bash
pnpm install
```

```bash
pnpm db:up
```

```bash
pnpm db:migrate
```

```bash
pnpm db:seed
```

```bash
pnpm dev
```

- `pnpm install` also generates the Prisma client and builds the shared schemas.
- `pnpm db:up` starts Postgres on `localhost:5435` and Redis on `localhost:6380`.
- `pnpm db:migrate` applies the migrations in `apps/api/prisma/migrations`.
- `pnpm db:seed` builds the API, imports the provider catalogue (`apps/api/prisma/seed/provider-products.json`, 570 products) into `DATABASE_URL`, saves each channel's [listings](#3-listing-grouping) and queues the Shopee and Lazada ones to [publish](#publishing-and-price-pushes) once the app runs. Re-running it changes nothing.
- `pnpm dev` runs the API on `http://localhost:3000` (`GET /health` checks Postgres and Redis) and the [admin](#admin-app) on `http://127.0.0.1:3001`. The admin may show "Could not load this page" for the few seconds the API takes to start. If 3001 is taken, both stop.
- A fresh database has listings but no orders, so the admin's Orders, Refunds and Report screens are empty until you [run the scenarios](#walk-through-the-scenarios).
- The API listens on all network interfaces (the admin and the databases only on `127.0.0.1`). On a network you do not trust, set your own `ADMIN_API_KEY`: the one in `.env.example` is public.

Stop the databases with `docker compose down`; add `-v` to delete their data too.

To run the API in Docker instead of `pnpm dev` (both use port 3000, so stop `pnpm dev` first; it applies migrations on start, and starts Postgres and Redis):

```bash
docker compose --profile full up -d --build
```

Then seed with `docker compose exec api node dist/seed.js`. The admin is not in Docker: after `pnpm install`, run it with `pnpm --filter admin dev`. Stop everything with `docker compose --profile full down`.

### Environment variables

`.env.example` works as copied for everything here. All are checked with zod at startup, and the API refuses to start with a missing or invalid one.

| Variable | What |
| --- | --- |
| `DATABASE_URL`, `REDIS_URL`, `PORT` | Where the app's data and queues are, and the port it serves. Change `API_URL` with `PORT`, and keep 3000 under Docker |
| `TEST_DATABASE_URL`, `TEST_REDIS_URL` | For tests only. The database is wiped, so its name must end in `_test` |
| `ADMIN_API_KEY` | Sent as `x-admin-api-key` on admin routes; at least 32 characters |
| `API_URL` | Where the admin app reaches the API; `http://127.0.0.1:3000` if unset |
| `PROVIDER_MODE` | `stub` (in-memory, as shipped) or `http` |
| `PROVIDER_BASE_URL`, `PROVIDER_ACCOUNT_ID`, `PROVIDER_SECRET` | The provider's API; placeholders |
| `PROVIDER_WEBHOOK_SECRET` | Checks the provider's webhook signatures |
| `CHANNEL_MODE` | `stub` (as shipped) or `http` |
| `SHOPEE_PARTNER_ID`, `SHOPEE_PARTNER_KEY`, `SHOPEE_BASE_URL`, `SHOPEE_SHOP_ID`, `SHOPEE_PUSH_CALLBACK_URL` | Shopee app and shop; the last three are needed with `http` |
| `LAZADA_APP_KEY`, `LAZADA_APP_SECRET`, `LAZADA_SELLER_ID` | Lazada app and seller; the last is needed with `http` |

### Admin app

A thin back-office on port 3001 over the API's admin routes. It holds no business logic and no database connection: pages are rendered on the server, and forms go through Server Actions, so the admin key never reaches the browser ([ADR 0018](docs/adr/0018-admin-app.md)).

| Screen | What |
| --- | --- |
| Listings | Each channel's listings with tiers, variation count, price range and highest ÷ lowest; the current markup and FX rate, and a form to change them |
| Prices (a listing) | Default and override price per variation, set or clear the override, push status |
| Refunds | Approve or reject a website refund (the amount starts at the eSIMs' unit prices), then record each provider credit |
| Orders | Filtered and paged; an order's eSIMs, their states and its profit entries |
| Report | Profit by day × channel × destination, with the refund rate |

There is **no login**: it listens on `127.0.0.1`, refuses other host names, and trusts whoever can reach it. It is not in Docker.

### Walk through the scenarios

```bash
pnpm demo
```

Boots the app in-process with the stub provider and channels and drives it over HTTP and signed stub pushes: website order, Shopee multi-item order, duplicate order push, duplicate provider webhook, provider failure and retry, refunds before activation, after use and partial on the website, Shopee and Lazada (Lazada's partial one matched by line id, and also the after-use case), a provider webhook arriving after a refund, profit per order and the report. Each step asserts its outcome. It needs only Postgres and Redis (no `pnpm dev`; stop one that is running, as the two would take each other's work), adds its orders to the seeded `DATABASE_URL`, and can be run again. It refuses to run unless both stubs are on. Like `pnpm dev`, it publishes any listings still queued; in stub mode the published items are forgotten when it exits ([Publishing](#publishing-and-price-pushes)).

```bash
pnpm report:profit
```

```bash
pnpm listings:print
```

## 5. Tests

With `pnpm db:up` running:

```bash
pnpm test
```

```bash
pnpm typecheck
```

The admin app has one Playwright smoke test (approve a refund, then record its provider credit) and a check that it refuses a foreign host name. The command builds everything, starts the API with stubs on the test database (which it wipes) and the admin, on ports 3100 and 3101. Install the browser once:

```bash
pnpm --filter admin exec playwright install chromium
```

```bash
pnpm test:e2e
```

Vitest runs two projects:

- **unit**: `apps/api/src/**/*.spec.ts`, no services needed.
- **db**: `apps/api/test/**/*.e2e-spec.ts`, Nest app + supertest against the `esim_test` database. The run migrates it first, and every file starts from empty tables, so files run one at a time. Tests queue jobs in their own Redis database (`TEST_REDIS_URL`, default 15). Compose creates `esim_test` the first time the Postgres volume starts; if your volume predates that, run `docker compose down -v` and `pnpm db:up` again.

| What is covered | Where |
| --- | --- |
| Grouping: every limit, every product listed once, over the whole catalogue | `src/listings/*.spec.ts` |
| Catalogue import and normalisation, listing generation | `test/catalogue-import`, `test/listings-generate`, `src/catalogue` |
| Database rules: the unique and CHECK constraints that idempotency and money rest on | `test/schema-constraints` |
| Default and override prices, the 7× guard, publishing and price pushes with retries | `test/pricing`, `test/publishing` |
| Orders: all three channels, duplicates, concurrent sightings, push and poll | `test/order-intake` |
| Provider webhooks: duplicates, failures, late success, delivery | `test/provider-webhook` |
| Refunds: before activation, after use, partial, returns out of order, cancellations, provider credit | `test/refunds` |
| Profit per order, settlement sync, FX rounding, the report's split, day boundary and refund rate | `test/profit`, `test/profit-report`, `src/profit` |
| Provider client, signatures, Shopee and Lazada clients against a local HTTP server | `src/provider`, `src/channels` |
| The admin's read routes and API key guard, refunded eSIM usage | `test/admin-reads`, `src/auth`, `src/refunds` |
| The website's public listing route | `test/website-listings` |
| Environment validation (including `.env.example` as shipped), health check, marketplace token refresh | `src/config`, `test/health`, `test/shop-token` |
| Refund approval and provider credit through the admin UI; the host name check | `apps/admin/e2e` |

Not covered: no live provider or shop has been called, and `pnpm demo` is a walkthrough, not part of `pnpm test`.

## 6. Assumptions

**Catalogue and listings**

- **Catalogue source:** the provided file (`apps/api/prisma/seed/provider-products.json`); `products/list` is not polled. Replacing the file and re-running `pnpm db:seed` adds, updates and discontinues products. The website hides and refuses a discontinued one, but nothing removes it from Shopee or Lazada, where an order for it would still be taken and sent to the provider, which refuses products off sale (`4013`).
- **Shop page:** there is no storefront UI. The website reads its listings from the public `GET /listings`, which returns the whole catalogue in one response, with no rate limit or cache.
- **Unlimited detection:** a day pass is unlimited when it has no `highSpeed` cap and its `ruleDesc` starts with "Unlimited". A day pass with neither is rejected at import, not guessed. Hong Kong & Macau's 100GB/Day passes are capped, but are its top tier and listed apart like unlimited ones.
- **Dropped products:** none. All 570 are listed on every channel; one that costs more than a longer plan is flagged for an admin ([ADR 0008](docs/adr/0008-listing-grouping.md)).
- **Limits beyond the brief** come from the platforms' docs (20 Shopee values per tier; Lazada's tier limits). A third-party claim of a 7× rule on Lazada is not applied ([ADR 0008](docs/adr/0008-listing-grouping.md)).

**Orders and the provider**

- **Webhook signature arrays:** the spec does not say how arrays are flattened; we use index paths (`data.data.0.iccid`), so every element is signed, without depending on the provider's JSON formatting. If wrong, profile and order status events fail loudly, and the fix is one function ([ADR 0009](docs/adr/0009-webhook-signature-array-rule.md)).
- **Push and poll:** Shopee and Lazada pushes are the main path, a 10-minute poll the backstop for lost order pushes. Returns are push only, with an admin sync ([ADR 0012](docs/adr/0012-order-intake.md), [0015](docs/adr/0015-refunds.md)).
- All 570 products activate on first use (`AUTO_ACTIVATE`), so no `startDate` is sent.
- eSIMs are bought only once an order is paid. A provider failure is not retried automatically, since "no card" and "low balance" need a person ([ADR 0013](docs/adr/0013-provider-webhooks-and-delivery.md)).
- **Delivery is a stub** (a log line per channel); only Lazada has a digital-goods call. Shopee has no virtual-goods API and may never release escrow without one ([ADR 0010](docs/adr/0010-channel-adapters.md)).
- **Payment is out of scope:** a website order is paid on arrival, with no gateway fee.

**Refunds and money**

- Shopee returns name only the model and a quantity, so the least-used eSIMs are refunded first; Lazada names each unit ([ADR 0015](docs/adr/0015-refunds.md)).
- **FX:** each order keeps the USD→MYR rate configured when it was placed; each USD entry is rounded half-up to 2 decimals before summing ([ADR 0016](docs/adr/0016-profit-per-order.md)). Default price = `netPriceUsd × 1.5 × 4.00`, configurable.
- Marketplace buyer refunds are already netted in Shopee's escrow and Lazada's finance figures, so they are shown, not subtracted again.
- A marketplace figure is an estimate until the platform settles. A unit that failed and was never retried or refunded keeps its income, so profit is overstated until an admin acts.
- **Report:** destination is the provider's country group, the day is Malaysian, and order-level money is split across items by sale value. A website buyer refund goes only to the eSIMs it names; a marketplace's refund figure names none, so in an order mixing destinations it is spread across all of them ([ADR 0017](docs/adr/0017-profit-report.md)).

## 7. Next steps

1. **Confirm against real systems:** the provider's array signature rule, Lazada's payload shapes and SellerSku rules (our codes contain `/`), and both settlement feeds ([ADR 0010](docs/adr/0010-channel-adapters.md)).
2. **Catalogue:** paging or caching for `GET /listings`, a `products/list` sync, delisting discontinued products on the marketplaces, and an admin action to place new ones.
3. **Real delivery** by email and Shopee chat or virtual goods, a redeliver action, and a sweeper for eSIMs whose job was lost.
4. **Refunds:** call the provider's `order/terminate` for refunded eSIMs in use, and poll returns so a lost push is not a lost refund ([ADR 0015](docs/adr/0015-refunds.md)).
5. **Security:** a login for the admin app and real admin users instead of one API key, authentication and rate limits on the website routes, marketplace tokens encrypted at rest.
6. **Scale:** report totals in SQL or daily rollups, paging for the long admin lists, spreading settlement sync across jobs. These and smaller limits are marked `shortcut:` in the code.

## How each flow works

### Provider

Inject `PROVIDER_CLIENT` for `createOrder` (returns the provider `orderNo`) and `findOrders`. `PROVIDER_MODE=http` calls `PROVIDER_BASE_URL`, caching the token and replacing it on expiry or code `2003`/`2004`; `PROVIDER_MODE=stub` (the default in `.env.example`, since the provider has no sandbox) is an in-memory provider that also builds signed order-created webhooks. Failures are a `ProviderError` whose `retryable` says whether to retry with the same idempotency key. `verifyWebhook(body, PROVIDER_WEBHOOK_SECRET)` checks a webhook's signature; arrays are signed with index paths ([ADR 0009](docs/adr/0009-webhook-signature-array-rule.md)).

### Channels

Shopee and Lazada sit behind four interfaces in `apps/api/src/channels/channel-adapters.ts` (`ListingPublisher`, `OrderFeed`, `SettlementFeed`, `ReturnFeed`), looked up per channel through `CHANNEL_REGISTRY`; the website has no entry, so there is nothing to push or fetch for it ([ADR 0010](docs/adr/0010-channel-adapters.md)). `CHANNEL_MODE=stub` (the default) serves an in-memory `StubChannel` per channel with canned orders, settlements, returns and signed pushes for tests. `CHANNEL_MODE=http` serves the real Shopee client (`apps/api/src/channels/shopee/`, needs `SHOPEE_BASE_URL`, `SHOPEE_SHOP_ID` and `SHOPEE_PUSH_CALLBACK_URL`), and the real Lazada client (below). With no live shop, the Shopee client is tested only against a local HTTP server: it refuses listings over Shopee's limits before calling the API, and its errors say whether a retry can help (`ShopeeError.retryable`). Platform clients get a shop's access token from `withShopToken`, which refreshes it under a row lock so a single-use refresh token is never spent twice. Listing fields we do not model come from `LISTING_DEFAULTS` (placeholders).

**Lazada** (`apps/api/src/channels/lazada/`, used when `CHANNEL_MODE=http`): calls `api.lazada.com.my` signed per Lazada's documented scheme for the seller in `LAZADA_SELLER_ID`. `pnpm build && pnpm --filter api lazada:authorize <code>` exchanges a seller's authorization code, saves its tokens and prints the seller id for `LAZADA_SELLER_ID` (run it before switching to `CHANNEL_MODE=http`, which needs that id to start); after that `withShopToken` refreshes them, and a warning is logged when the refresh token may end within a week of the next refresh, since refreshing never extends it and the seller must authorize again. Listings over Lazada's limits (2 tiers, 50 values per tier, 60 variations, 15/20-character names and values, no `"^~<>|`) are refused before any call. Orders arrive one item per unit and are grouped into quantities; `markDelivered` uses Lazada's digital-goods delivery. `listUpdatedOrders(since, until)` returns the ids of orders updated in a window through `/orders/get`, splitting the window when it holds more than the 5,100 orders the offset limit reaches, for the poll job of ADR 0012. Finance transactions map to settlement entries by `fee_type` (ADR 0010), and reverse-order amounts, which Lazada sends in cents, are converted to MYR. A `LazadaError` says whether a failure is `retryable` (rate limits, 5xx, timeouts, garbled replies, Lazada-side `ISP` errors) or permanent. Everything is tested against a local HTTP server; no live shop has been called, and these are unconfirmed: the JSON `payload` for SKU removal and price updates (Lazada's examples are XML), and adding variations to a live item through `/product/update` with `AssociatedSku` (DOC 120259) while the API page also lists "skuId is a mandatory field" (error 4216).

### Pricing

A variation sells at its override price, or else at `netPriceUsd × markup × USD→MYR rate`, rounded to 2 decimal places half-up in decimal arithmetic and never stored ([ADR 0011](docs/adr/0011-price-changes.md)). `PricingService.priceFor(variationId)` and `pricesForListing(listingId)` in `apps/api/src/pricing/` return `{ priceMyr, source }`.

| Admin route | Body | Effect |
|---|---|---|
| `PUT /admin/variations/:id/override` | `{ "priceMyr": "19.90" }` | Sets the price of that variation, on its channel only |
| `DELETE /admin/variations/:id/override` | | Back to the default price |
| `PUT /admin/pricing-config` | `{ "markup": "1.5", "fxRateUsdMyr": "4" }` | Changes every default price; lists the listings it flagged |
| `GET /admin/pricing-config` | | The current markup and rate |
| `GET /admin/listings?channel=` | | Each listing with its tiers, variation count, price range, highest ÷ lowest, publish status and flag; `channel` is `WEBSITE`, `SHOPEE`, `LAZADA` or left out for all |
| `GET /admin/listings/:id/variations` | | Each variation's default, override and selling price, with its push status |

Decimals are sent as strings. A price change that would take a Shopee listing past 7× is refused (422) with the range that would pass; a listing already past it accepts changes that narrow the gap, so it can be repaired. A markup, rate or catalogue cost change is always saved, and a Shopee listing it pushes past 7× gets a `flaggedReason`. A change that moves a price queues one `listing-prices-changed` outbox message per affected Shopee or Lazada listing, unless one is already pending; saving what is already there queues nothing.

### Async work

Work outside a request goes through a transactional outbox and then BullMQ ([ADR 0003](docs/adr/0003-outbox-then-queue.md)). Code writes an `OutboxMessage` in the transaction that causes the work (`writeOutbox` in `apps/api/src/queue/outbox.ts`); every second the relay claims `PENDING` rows with `FOR UPDATE SKIP LOCKED`, adds each to its queue under job id `outbox-<row id>` and marks it `SENT`. A type with no entry in `OUTBOX_ROUTES` stays `PENDING`. A marketplace fetch is tried 5 times (the poll is the backstop); an eSIM purchase is retried with exponential backoff capped at 10 minutes, for about a week, always with the same idempotency key. A listing publish or price push is tried 8 times, from 30 s apart and doubling.

### Publishing and price pushes

([ADR 0014](docs/adr/0014-publishing-and-price-pushes.md)) Shopee and Lazada each have one queue worked one job at a time, so two jobs for a listing never overlap. The website publishes nothing.

- **Publish** creates the item with the current prices, stores the item and SKU ids and marks the variations `SYNCED` with `pushedPriceMyr`. `pnpm db:seed` and `pnpm listings:publish` queue every listing never queued before.
- **Price push** (one message per listing, see [Pricing](#pricing)) reads the current prices and sends those that differ from `pushedPriceMyr`; the adapter splits them into the platform's batches. A listing not yet published is left `PENDING` for its publish.
- **Status** is on the rows: `Listing.publishStatus` and `publishError`, `Variation.priceSyncStatus` and `priceSyncError`. A retryable failure keeps `PENDING` with the error; a permanent one, or the last attempt, sets `FAILED`.
- **Half-made items.** Shopee's error names the item, so its id is stored and the retry finishes it. Lazada's only names it in the message: the listing becomes `FAILED`, bulk publish leaves it alone, and an admin links the item (below). A create that times out or gets a server error is treated the same way on both, since the item may exist: it is not retried, and the error says to check the platform first.
- **7× flag.** A flagged Shopee listing is neither published nor pushed. Setting or clearing an override that brings it back within 7× clears the flag and queues what was held; a markup or rate change that does so does not, so re-save an override.

| Admin route | Effect (all answer 202) |
|---|---|
| `POST /admin/listings/publish?channel=` | Queues every listing never queued before; `channel` is `SHOPEE`, `LAZADA` or left out for both |
| `POST /admin/listings/:id/publish` | Queues one unpublished listing again. Body `{ "externalItemId": "…" }` links an existing item, so none is created |
| `POST /admin/listings/:id/push-prices` | Queues a published listing's prices again |

With `CHANNEL_MODE=stub` the published items live in the app's memory: after a restart, a price push for one of them fails.

### Orders

([ADR 0012](docs/adr/0012-order-intake.md)) An order is stored once per (channel, external order id), and the first time it is seen paid, one eSIM per unit is created with its outbox message in the same transaction. A worker then saves a `ProviderPurchase` with a UUID v4 idempotency key and only then calls the provider. A permanent provider error fails the purchase and the eSIM.

| Route | What it does |
|---|---|
| `GET /listings` | The website's shop page, public and read-only: each website listing's `id`, `title`, `tiers` and `variations` (`id` to order, `tierValues`, `priceMyr`). Discontinued products are left out, as is a listing with nothing on sale. |
| `POST /orders` | Website order: `{ orderNo, buyer: { name, email }, items: [{ variationId, quantity }] }`, up to 10 items of quantity 1-10. 201; the same body again is 200 with the stored order; a different body under the same `orderNo` is 409. |
| `POST /webhooks/shopee`, `POST /webhooks/lazada` | Marketplace push: checks the signature (401), stores it once and queues the fetch. |
| `POST /admin/esims/:id/retry` | Buys again, with a new key, for an eSIM whose purchase failed (admin key; 202, or 409 if it did not fail). |
| `GET /admin/esims?status=FAILED` | eSIMs in one status (500 at most, flagged then newest), with the provider's error and any `flaggedReason` (admin key). |
| `GET /admin/orders?channel&from&to&page&limit` | Orders, newest first, with their eSIM states; `from` and `to` are days in Malaysia, both included; 50 a page, 100 at most (admin key). |
| `GET /admin/orders/:id` | One order's items and eSIMs with their latest purchase, without the LPA string (admin key). |
| `POST /webhooks/provider` | The provider's webhooks: checks the signature (401), else always `{"code":"0000","msg":"success"}`. |
| `GET /orders/:orderNo/esims?email=` | A website buyer's eSIMs with their LPA string once issued; refunded ones are hidden. 404 for a wrong email. |
| `POST /orders/:orderNo/refunds` | A website buyer asks to refund some of their eSIMs (see [Refunds](#refunds)). |

Every 10 minutes a poll also fetches the orders each marketplace updated in the last hour, so a lost push is not a lost order, and retries every pushed order that has not synced yet, however old. A line whose seller SKU matches no variation stops the whole order: the reason is on the `InboundEvent` (or in the log) until an admin fixes it. With `PROVIDER_MODE=stub` no provider webhook arrives by itself, so eSIMs stay `PURCHASING`.

`POST /orders` has no authentication or rate limit, because payment is out of scope: add both before it is reachable without a payment step in front.

### Provider webhooks and delivery

([ADR 0013](docs/adr/0013-provider-webhooks-and-delivery.md)) A webhook is applied inside the request, in one transaction: the `InboundEvent`, the eSIM and its purchase, and the delivery outbox message. A repeat hits the unique dedupe key and changes nothing. A signed event of an unknown type or shape, or for something we do not know, is acknowledged and kept on its `InboundEvent` with `error` set.

An order-created event issues or fails one eSIM; a failure is never retried automatically. A success that arrives late is always recorded on its purchase, and an eSIM that needs a person (issued after a refund, or bought twice) gets a `flaggedReason`. Profile and order status events only update the mirrored statuses, and only forwards in the provider's time.

A worker then delivers each issued eSIM, at least once: it sends (a log line on every channel, as no mail or chat API exists), tells Lazada the unit was delivered, then marks it `DELIVERED`. Delivery is retried for about 40 minutes; a channel refusal a retry cannot fix stops at once, and the eSIM stays `ISSUED`.

### Refunds

([ADR 0015](docs/adr/0015-refunds.md)) A refund covers one or more eSIMs of one order. It keeps what the **buyer** got back (`buyerRefundMyr`) apart from what the **provider** credited us (`providerCreditUsd`, per eSIM). It is `REQUESTED`, `APPROVED` or `REJECTED`:

- While `REQUESTED` nothing changes: delivery goes on.
- At `APPROVED` each eSIM becomes `REFUNDED`. It is not bought, delivered or shown again, and an approved refund ignores later platform changes. If the provider issues it anyway, it is stored, not delivered, and flagged.
- `REJECTED` leaves the eSIMs as they were; they can be refunded again. An eSIM is in at most one refund that is not rejected.

| Where it starts | How |
|---|---|
| Website | `POST /orders/:orderNo/refunds` `{ "email", "esimIds" }`. 201 `REQUESTED`; 404 alike for a wrong email, unknown order or foreign eSIM; 409 if an eSIM is refunded or waiting; 400 for an empty list. An admin approves or rejects. |
| Shopee, Lazada return | The return push is stored and becomes a job that fetches the return and applies what it now says, so repeats and reordering are harmless. Lazada names each unit; Shopee only the model and a quantity, so the least-used eSIMs are taken first and the picks stay. |
| Shopee cancellation after payment | Order intake records an approved refund of every eSIM not yet refunded (`CANCEL-{order_sn}`). Lazada cancellations arrive as returns. |

A return that beats its order, or names a unit an undecided return still holds, is retried for about an hour. One whose quantity, SKU or line ids cannot be matched records nothing: the reason is on the `InboundEvent` and in the log.

| Admin route | What it does |
|---|---|
| `GET /admin/refunds?status=&awaitingCredit=true` | Refunds (newest 500) with each eSIM's cost, credit, flag and usage (`NOT_INSTALLED`, `IN_USE`, `UNKNOWN`). |
| `POST /admin/refunds/:id/approve` | Website only. `{ "buyerRefundMyr": "5.00" }` for a used eSIM; without it, the eSIMs' unit prices. Never more. |
| `POST /admin/refunds/:id/reject` | Website only. |
| `POST /admin/refunds/sync` | `{ "channel", "externalRefundId" }`: fetches one marketplace return by hand. |
| `PUT /admin/refund-items/:id/provider-credit` | `{ "creditUsd": "1.20" }`, from 0 to the eSIM's cost. Recording it again corrects it. |

The provider has no refund API: an admin asks its support team, then records the credit. The three cases in the brief differ only in the amounts: before activation the buyer gets the unit price and the provider usually credits the cost; after use both are smaller, possibly 0; a partial refund names some of the eSIMs and the rest stay active.

A website approval writes a `BUYER_REFUND` settlement entry, and each credit writes the eSIM's one `PROVIDER_CREDIT` entry. Marketplace buyer refunds are left to the channel's settlement figures, so they are not counted twice.

**Accepted gaps.**

- There is no poll for returns: one whose push is lost is unseen until an admin syncs it.
- A refund approved between the delivery worker's status check and its send still delivers that QR once. The eSIM is hidden everywhere afterwards.
- A refunded eSIM that was in use keeps working until it expires: `order/terminate` is not called, as only some card types support it. It is the next step.
- The website refund request has no rate limit, like `POST /orders`.
- If a fetch of a return is overtaken by a later one, a rejected return can show `REQUESTED` until the next push or sync.

### Profit

([ADR 0016](docs/adr/0016-profit-per-order.md)) Profit per order is the sum of its settlement entries, in MYR:

**profit = channel net income (income − fees) − eSIM costs + provider credits − buyer refunds the channel has not already netted**

Each entry says what it is (`label`), where it came from (`source`), its currency and whether it is final.

| Number | Where it comes from (`source`) | Currency | Written |
|---|---|---|---|
| Channel income, website | The order total (`WEBSITE_PAYMENT`). No gateway fee is taken off: payment is out of scope. | MYR | When the order is stored; final. |
| Channel income and fees, Shopee | Escrow detail (`SHOPEE_ESCROW`): what Shopee pays (`escrow_amount`), with commission, service and transaction fees shown on their own lines. | MYR | An estimate (the order total) when the order is paid; replaced by the sync. Final once Shopee releases the payout. |
| Channel income, fees and buyer refunds, Lazada | Finance transactions (`LAZADA_FINANCE`), one entry each. | MYR | Same estimate, replaced by the sync. Final once paid. |
| eSIM cost | The provider product's `netPrice` when the order was paid, kept on the eSIM (`PROVIDER_NET_PRICE`). | USD | When the provider issues the eSIM, even after a refund; final. |
| Buyer refund, website | What the admin approved (`WEBSITE_PAYMENT`). | MYR | At approval; final. |
| Provider credit | What an admin recorded from the provider (`ADMIN`). | USD | When recorded; final. |

**FX.** USD entries are converted at the USD→MYR rate configured when the order was placed (`Order.fxRateUsdMyr`, returned as `fxRateUsdMyr`), so later rate changes never rewrite an order. Each entry is rounded half-up to 2 decimals, then the entries are summed.

**Marketplace refunds** are already inside Shopee's escrow and Lazada's transactions, so they are not subtracted again: each approved one is listed in `infoLines` with the buyer's amount. Until the platform's figures arrive, the line says the refund is awaiting them and is not in the estimate, so profit reads high until the sync. An order with no entry from the platform, not even the estimate, as after a cancellation, says so there instead.

**Cancellations.** When a marketplace reports an order cancelled, its figures that are not final are removed once, leaving costs, credits and final figures; what a later sync records stays.

**Settlement sync.** A job every 6 hours fetches marketplace orders placed in the last 90 days that still have a figure that isn't final (Shopee only once `COMPLETED`) and replaces that channel's entries with what it returns. An empty answer keeps what is there. Once all are final, the order is not fetched again, except once when a marketplace refund is approved, so a refund that arrives late is still netted.

| Admin route | What it does |
|---|---|
| `GET /admin/orders/:id/profit` | Every entry, the refund information lines, totals per kind, `profitMyr` and `isFinal`. |
| `GET /admin/orders/profit?from&to&channel&page&limit` | The same per order, newest first. `from` and `to` are days in Malaysia, both included; 50 a page, 100 at most. |
| `POST /admin/orders/:id/settlement/sync` | Fetches one order now and returns its profit, with `result`: `UPDATED`, `NOTHING_YET`, `ALREADY_FINAL`, `NOT_COMPLETED` or `TOO_OLD` (a Lazada order over 179 days old). 409 for a website order, 502 if the platform fails. |

`isFinal` is true when the order has entries, all of them final, and no refunded eSIM that was bought still waits for its credit. An eSIM never bought costs nothing and awaits none. A website order is also not final while an eSIM is still to be bought or has failed (retry or refund it); a refunded eSIM whose purchase the provider accepted and has not reported on counts as still being bought. A cancelled marketplace order with no entries is final once no purchase is running.

The three refund cases show up as amounts: before activation the buyer refund equals the price and the credit usually the cost; after use both are smaller, and a credit of 0 leaves the cost as a loss; a partial refund does either for some eSIMs only.

**Accepted gaps.**

- A marketplace figure is an estimate until the platform settles, which can take days or weeks.
- The extra fetch after a refund runs at approval, retried for about an hour. A platform that books the refund later is listed in `infoLines` but, once figures are final, not in the entries. So is a refund on a Lazada order over 179 days old.
- A unit that failed and was neither retried nor refunded keeps its income with no cost.
- A marketplace order can be `isFinal` once the platform's figures are, while an eSIM is still being bought or has failed.
- A refunded eSIM whose create call got no answer is not waited for, so its order can count as final until the webhook adds the cost. A webhook that never arrives for an accepted purchase leaves its order not final.
- Before the first settlement sync, a marketplace refund's information line says it is included in the platform's figures although only the estimate exists, which takes no refund off.
- A double purchase counts one cost only; the eSIM is flagged for the provider.
- The backfills give orders from before this feature their eSIM costs and an order-total income. A marketplace one stays an estimate if it is over 90 days old, until an admin syncs it.
- Orders over 90 days old stop syncing; use the admin sync. A Lazada order over 179 days old cannot be fetched at all, as the adapter would get only part of its transactions, so it keeps what it has. So does anything the platform books on a cancelled order after its estimate is removed, unless it comes with a return.

### Report

([ADR 0017](docs/adr/0017-profit-report.md)) **Profit by day × channel × destination, with refund rate.** Why this one: it is built from the settlement ledger, so it answers what the business earns after refunds and provider credit, which best-seller or refund-rate lists alone would not.

```bash
pnpm report:profit --channel SHOPEE
```

`--from 2026-01-01 --to 2026-01-31` narrows it to those days.

`GET /admin/reports/profit?from&to&channel` (admin key) returns the same rows; all three filters are optional, and `from` and `to` are Malaysian days, both included.

- **Row:** day the order was placed (Malaysia time), channel, destination (`countryGroup`, so a regional plan is one destination).
- **Money:** `income`, `fees`, `buyer refunds`, `eSIM cost`, `provider credit` and `profit` in MYR, from the same per-order figures as [Profit](#profit). A website buyer refund is split across the eSIMs it names; the other order-level money is split across items by `unitPriceMyr × quantity`, the rounding remainder to the largest; each eSIM's cost and credit go to its own destination.
- **Refund rate:** refunded eSIMs that were bought ÷ eSIMs bought.
- **Not final:** how many of the row's orders are not `isFinal`, as [Profit](#profit) defines it. Estimates are included.
