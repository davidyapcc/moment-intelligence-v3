# eSIM channel management (v3)

Lists, prices, sells, delivers and refunds travel eSIMs on the website, Shopee and Lazada, buying each eSIM from an upstream provider. Domain language: [CONTEXT.md](CONTEXT.md). Decisions: [docs/adr/](docs/adr/).

## Layout

| Path | What |
| --- | --- |
| `apps/api` | NestJS 12 API: Prisma 7 (pg adapter) on Postgres, BullMQ on Redis, zod-validated config |
| `apps/admin` | Placeholder for the Next.js back-office (later slice) |
| `docker-compose.yml` | Postgres (`esim` and `esim_test` databases) and Redis; the API under the `full` profile |

## Start from a clean checkout

Needs Node 22.9+, pnpm 12 and Docker.

```bash
cp .env.example .env
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm dev
```

`pnpm install` also generates the Prisma client. `pnpm db:up` starts Postgres on `localhost:5435` and Redis on `localhost:6380`. `pnpm db:seed` builds the API and imports the provider catalogue (`apps/api/prisma/seed/provider-products.json`, 570 products) into `DATABASE_URL`; re-running it changes nothing (in Docker: `docker compose exec api node dist/seed.js`). The API listens on `http://localhost:3000`, and `GET /health` checks Postgres and Redis.

To run the API in Docker too (it applies migrations on start):

```bash
docker compose --profile full up -d --build
```

## Tests

```bash
pnpm test
```

Vitest runs two projects:

- **unit**: `apps/api/src/**/*.spec.ts`, no services needed.
- **db**: `apps/api/test/**/*.e2e-spec.ts`, Nest app + supertest against the `esim_test` database. The run migrates `esim_test` first, and every file starts from empty tables, so files run one at a time. `TEST_DATABASE_URL` must name a database ending in `_test`, because the suite wipes it.

Compose creates `esim_test` the first time the Postgres volume starts. If your volume predates that, run `docker compose down -v` and `pnpm db:up` again.

## Environment

Every variable is listed in [.env.example](.env.example) and checked with zod at startup; the API refuses to start with a missing or invalid one. Provider, Shopee and Lazada values are placeholders: there are no live credentials.

Admin routes use `@UseGuards(AdminApiKeyGuard)` and expect the `x-admin-api-key` header to equal `ADMIN_API_KEY`.

## Provider

Inject `PROVIDER_CLIENT` for `createOrder` (returns the provider `orderNo`) and `findOrders`. `PROVIDER_MODE=http` calls `PROVIDER_BASE_URL`, caching the token and replacing it on expiry or code `2003`/`2004`; `PROVIDER_MODE=stub` (the default in `.env.example`, since the provider has no sandbox) is an in-memory provider that also builds signed order-created webhooks. Failures are a `ProviderError` whose `retryable` says whether to retry with the same idempotency key. `verifyWebhook(body, PROVIDER_WEBHOOK_SECRET)` checks a webhook's signature; arrays are signed with index paths ([ADR 0009](docs/adr/0009-webhook-signature-array-rule.md)).

## Channels

Shopee and Lazada sit behind four interfaces in `apps/api/src/channels/channel-adapters.ts` (`ListingPublisher`, `OrderFeed`, `SettlementFeed`, `ReturnFeed`), looked up per channel through `CHANNEL_REGISTRY`; the website has no entry, so there is nothing to push or fetch for it ([ADR 0010](docs/adr/0010-channel-adapters.md)). `CHANNEL_MODE=stub` (the only mode until the real clients land) serves an in-memory `StubChannel` per channel with canned orders, settlements, returns and signed pushes for tests. Platform clients get a shop's access token from `withShopToken`, which refreshes it under a row lock so a single-use refresh token is never spent twice. Listing fields we do not model come from `LISTING_DEFAULTS` (placeholders).

## Async work

Work outside a request goes through a transactional outbox and then BullMQ ([ADR 0003](docs/adr/0003-outbox-then-queue.md)). The BullMQ connection, the relay loop and the `OutboxMessage` table exist; the relay starts moving rows, and job types appear, with the first slice that writes them (DAV-10).

## Schema

[`apps/api/prisma/schema.prisma`](apps/api/prisma/schema.prisma), in the terms of [CONTEXT.md](CONTEXT.md). Every rule below that says "unique" or "at most" is a database constraint, not an application check, and `test/schema-constraints.e2e-spec.ts` proves the key ones against Postgres.

```mermaid
erDiagram
  ProviderProduct ||--o{ Variation : "sold as (once per channel)"
  Listing ||--|{ Variation : groups
  Variation ||--o{ OrderItem : "bought as"
  Order ||--|{ OrderItem : contains
  OrderItem ||--|{ Esim : "one per unit"
  Esim ||--o{ ProviderPurchase : "at most one live"
  Order ||--o{ Refund : has
  Refund ||--|{ RefundItem : covers
  Esim ||--o{ RefundItem : "refunded at most once"
  Order ||--o{ SettlementEntry : "money in and out"
  Esim |o--o{ SettlementEntry : "optionally for"
```

Standalone: `PricingConfig` (one row), `InboundEvent`, `OutboxMessage`, `ChannelCredential`.

- **Catalogue and listings.** A `ProviderProduct` is one provider catalogue item (`productCode` unique) with its current `netPriceUsd` and an `ACTIVE`/`DISCONTINUED` status. A `Listing` belongs to one channel and names up to two tiers; each `Variation` picks one tier value per tier (unique per listing) and maps to one provider product. A variation stores its listing's channel, so that (channel, provider product) can be unique, and a composite foreign key keeps that channel equal to the listing's ([ADR 0001](docs/adr/0001-listing-belongs-to-one-channel.md)). `flaggedReason` marks a listing a cost change pushed past its channel's limits ([ADR 0008](docs/adr/0008-listing-grouping.md)).
- **Prices.** Only `overridePriceMyr` is stored. The default price is worked out from `netPriceUsd x markup x fxRateUsdMyr`, which live in the one-row `PricingConfig` (1.5 and 4.00, inserted by the migration). Orders copy `unitPriceMyr` and `fxRateUsdMyr`, so later changes never rewrite them ([ADR 0006](docs/adr/0006-schema-shape.md)).
- **Orders.** An `Order` is unique on (channel, external order id), so the same order arriving twice fails. It stores the channel's raw status but no status of its own: that is derived from its eSIMs and refunds.
- **eSIMs and provider purchases.** Each unit of an order item is an `Esim` with our own state (`PENDING` to `DELIVERED`, `FAILED` or `REFUNDED`), kept apart from the provider's order and profile statuses. Each request to the provider is a `ProviderPurchase` with a unique idempotency key, `orderNo` and `channelOrderNo`. A partial unique index allows only one purchase per eSIM that is not `FAILED`, so a retry after a failure gets a new row and key ([ADR 0002](docs/adr/0002-provider-purchase-separate-from-esim.md)).
- **Refunds.** A `Refund` (unique on channel + external refund id) holds the buyer refund for one order. Each `RefundItem` covers one eSIM and its provider credit (null until an admin records it, zero allowed). The refund's status is copied onto its items by a cascading foreign key, so a partial unique index on items that are not `REJECTED` stops an eSIM being refunded twice, while a rejected request can still be made again.
- **Money.** Money columns are `Decimal(12,2)` with the currency in the name. `SettlementEntry` is the ledger profit is summed from ([ADR 0004](docs/adr/0004-profit-from-settlement-ledger.md)). Its `amount` is signed (money in `>= 0`, money out `<= 0`, enforced by a CHECK on its `kind`) and its `currency` column says which (USD for eSIM costs and provider credits, MYR for the rest, also a CHECK), so profit is the sum with USD entries converted at the order's rate. A partial unique index allows only one `ESIM_COST` entry per eSIM, so a retried job cannot count a cost twice.
- **Plumbing.** `InboundEvent` is unique on (source, dedupe key), so a repeated webhook fails its insert ([ADR 0007](docs/adr/0007-inbound-event-dedupe.md)). `OutboxMessage` holds async work written in the same transaction as its cause ([ADR 0003](docs/adr/0003-outbox-then-queue.md)). `ChannelCredential` keeps each marketplace shop's rotating tokens.

CHECK constraints (quantities, signs, currencies, at most two tiers, one data allowance per product, the single pricing row) are written by hand at the end of the migration, since Prisma cannot express them.
