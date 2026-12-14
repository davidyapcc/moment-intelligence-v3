# The admin app is a server-rendered Next.js client of the API, sharing request schemas through a contracts package

`apps/admin` is a thin back-office over the existing API: listings, prices, the refund queue, orders and the profit report. It holds no business logic and reads no database; every read and write goes through the API's admin routes with the admin API key.

- **Next.js, App Router, server components.** Pages fetch on the server. Forms submit through Server Actions, which call the API from a `server-only` module that reads `API_URL` and `ADMIN_API_KEY`. The key never reaches the browser, and the API needs no CORS.
- **Shared request schemas.** A `packages/contracts` workspace package holds the zod schemas for admin requests (override price, pricing config, refund approval, provider credit). The API validates with them and the admin validates its forms with them, so the two can't drift.
- **Read routes added to the API.** The screens need data the API didn't expose, so it gains read-only admin routes: `GET /admin/listings?channel=`, `GET /admin/listings/:id/variations`, `GET /admin/orders?channel&from&to` (paginated) and `GET /admin/orders/:id`. They return what the API already stores; nothing is computed in the admin.
- **No login.** The admin binds to `127.0.0.1` and trusts whoever can reach it. Real login is a README next step.
- **One command.** Root `pnpm dev` runs the API and the admin together (`pnpm -r --parallel dev`); the admin listens on port 3001. It is not in docker.
- **Plain CSS**, no component library.

The refund queue is the approval workflow: approve or reject a REQUESTED website refund (the amount defaults to the unit prices of the chosen eSIMs), then record each refund item's provider credit.

## Considered Options

- Browser calls the API directly: simpler, but the admin key would reach the browser, and the API would need CORS.
- A Next.js route-handler proxy: hides the key too, but adds a second HTTP layer that Server Actions already give.
- Copying the zod schemas into the admin: no new package, but two copies drift.
- Reading the database from the admin: no new routes, but business rules would leak into the UI and two apps would depend on the schema.
- A component library: faster to look polished, but more to install for five screens.

## Consequences

The API gains four read routes that only the admin uses. Anyone who can reach port 3001 on the machine has full admin access until login exists. The contracts package adds a build step the API now depends on.
