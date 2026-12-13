# eSIM channel management (v3)

Lists, prices, sells, delivers and refunds travel eSIMs on the website, Shopee and Lazada, buying each eSIM from an upstream provider. Domain language: [CONTEXT.md](CONTEXT.md). Decisions: [docs/adr/](docs/adr/).

## Layout

| Path | What |
| --- | --- |
| `apps/api` | NestJS 12 API: Prisma 7 (pg adapter) on Postgres, BullMQ on Redis, zod-validated config |
| `apps/admin` | Placeholder for the Next.js back-office (later slice) |
| `docker-compose.yml` | Postgres (`esim` and `esim_test` databases) and Redis; the API under the `full` profile |

## Start from a clean checkout

Needs Node 22+, pnpm 12 and Docker.

```bash
cp .env.example .env
pnpm install
pnpm db:up
pnpm db:migrate
pnpm dev
```

`pnpm install` also generates the Prisma client. `pnpm db:up` starts Postgres on `localhost:5435` and Redis on `localhost:6380`. The API listens on `http://localhost:3000`, and `GET /health` checks Postgres and Redis.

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

## Async work

Work outside a request goes through a transactional outbox and then BullMQ ([ADR 0003](docs/adr/0003-outbox-then-queue.md)). The BullMQ connection and the outbox relay loop exist; the outbox table and job types arrive with the schema and the slices that use them.
