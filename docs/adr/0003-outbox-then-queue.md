# Async work goes through a transactional outbox, then BullMQ

Buying eSIMs, delivering them, pushing prices to Shopee/Lazada and fetching marketplace orders all run outside the request. Each is first written as an outbox row in the same database transaction as the change that causes it, and a relay moves outbox rows onto BullMQ (Redis) queues for workers with retries and backoff. The outbox means a crash between the database write and the queue can never lose or duplicate work; BullMQ gives retries, backoff and visibility without hand-rolling a scheduler.

## Considered Options

- Outbox table with a polling worker only: no Redis, but retries, backoff and concurrency are hand-written.
- BullMQ only: enqueueing after commit can be lost on a crash; enqueueing before commit can run work for a rolled-back order.
- Kafka: far more infrastructure than three channels and one provider need.
- `@nestjs/outbox` (1.0.0, Nest core team): an outbox with its own relay, retries, dead letters and per-key ordering, which would replace both the hand-written relay and BullMQ. Not chosen: it is new, its Prisma path has no documented example, its tables sit in a `nest_outbox` schema outside Prisma's migrations, and BullMQ is the queue a reviewer will recognise.

## Consequences

There is one generic outbox table (type, payload, status, attempts, available-at). Business status stays on the domain rows (a provider purchase's status, a variation's price-sync status), so the outbox is only plumbing and can be drained or replayed without changing what the business sees.
