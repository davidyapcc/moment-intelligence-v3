# Stack: NestJS, Postgres, Prisma 7, BullMQ, zod, Vitest in a pnpm workspace

v3 is the version we submit, so it is built on the hiring team's own stack (NestJS, Next.js, Postgres, Docker, queues) wherever that costs little, and each piece is picked for what this domain needs.

- **NestJS** (API): the team's back-end framework. Its modules map one-to-one onto our slices (catalogue, listings, pricing, channels, orders, provider, refunds, reporting), and dependency injection lets the provider and Shopee/Lazada adapters be swapped for stubs in tests, which matters because no live credentials exist.
- **Postgres**: real `Decimal` and enums, partial unique indexes (e.g. at most one live provider purchase per eSIM) and `FOR UPDATE SKIP LOCKED` for the outbox relay. Idempotency rests on these constraints.
- **Prisma 7**: required by the brief; the current major version, with the pg driver adapter (already proven in v2).
- **BullMQ on Redis**: retries, backoff and concurrency for async work; see ADR 0003.
- **zod**: one way to validate everything untrusted, not only HTTP bodies but also provider webhooks and marketplace payloads, and the schemas can be shared with the admin app.
- **Vitest + supertest**, run against a separate `esim_test` database in the compose Postgres: idempotency and refund rules live in database constraints, so tests that mock the database would prove nothing. NestJS 12 is ESM-only and its official starter uses Vitest, so this is the runner a Nest reviewer now expects.
- **pnpm workspace** with `apps/api` and `apps/admin` (Next.js, last slice): the usual NestJS + Next.js back-office shape, set up from the start so adding the admin later moves no files.
- **Docker compose** runs Postgres and Redis; the API has its own Dockerfile and joins compose under a `full` profile, so a reviewer can start fast and the app is still containerised.
- **Admin routes** are protected by a static API key guard: cheap, and enough to show money-moving routes are not open. Real admin users are a next step.

## Considered Options

- Hono (v2): lighter, but off the team's stack, and structure and dependency injection would be hand-rolled.
- SQLite: zero setup, but no native decimal or enum and weak concurrency, which undermines the money and idempotency guarantees.
- Prisma 6 (v1): starting a new project on the previous major version has no upside.
- class-validator: the NestJS default, but it only validates decorated classes, so webhook and marketplace payloads would need a second tool.
- Jest: NestJS's runner before version 12. On ESM-only Nest 12 it needs either ts-jest, which caps TypeScript below 7, or Jest's experimental ESM mode.
- Testcontainers: isolated, but slower to start, and reviewers already run compose.
