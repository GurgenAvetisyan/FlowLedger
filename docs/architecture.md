# FlowLedger architecture

## Purpose and product boundary

FlowLedger is a modular-monolith demonstration of a secure merchant workspace. Its implemented
server-side domains are identity, authentication, users, merchants, merchant memberships, payments,
payment status history, merchant analytics, payment links, public checkout initiation, a default
local payment simulator, optional Stripe test-mode Checkout, optional local Anvil crypto checkout with fictional mUSDC, deterministic merchant financial insights and anomaly monitoring (with optional local Ollama or OpenAI-compatible LLM narration), and signed provider webhook
reconciliation.
Cryptocurrency, Stripe Connect, live charges, refunds/payouts, and general-ledger accounting
(beyond the optional local Anvil mUSDC demonstration) remain planned product areas rather than
current capabilities. FlowLedger is not a production-ready
financial platform. New modules and architecture changes require explicit approval and documentation
before implementation.

## Workspace boundaries

- `apps/web` owns browser presentation and server-state orchestration. It calls relative `/api`
  paths so the deployment edge or Vite proxy controls routing.
- `apps/api` owns HTTP concerns, environment validation, infrastructure lifecycles, and application
  modules. Its `auth`, `users`, `merchants`, `payments`, `payment-links`, `payment-providers`,
  `insights`, and `operations-agent` modules own the implemented server-side domains. App
  initialization is separate from the process entrypoint so dependencies can be injected in tests.
- `packages/shared` owns intentionally public transport schemas and their inferred TypeScript types.
  It must not depend on either application or become a general dumping ground.

Dependencies flow from applications toward shared contracts, never between applications. The API
remains one deployable modular monolith; splitting services requires a separately approved decision.

## Runtime and operations

The API exposes liveness at `GET /api/v1/health` and dependency readiness at
`GET /api/v1/ready`. Readiness checks PostgreSQL and Redis and returns a sanitized 503 response when
either dependency is unavailable or exceeds its deadline. HTTP starts independently from Redis so
liveness remains observable during infrastructure outages. PostgreSQL operations, Redis connection
and ping operations, readiness checks, and shutdown all use bounded deadlines. Redis reconnects
with capped exponential backoff and exposes explicit connection state. Shutdown is idempotent,
stops accepting requests, and then closes infrastructure clients.

Compose publishes web and API on `127.0.0.1` by default and runs an internal BullMQ worker that
reuses the API image. PostgreSQL and Redis are available solely on the internal network and persist
data in named volumes. Redis is shared by sessions, rate limits, and BullMQ with separate key
namespaces; PostgreSQL remains authoritative for financial state. Values in `.env.example` and the
Compose session-secret fallback are development defaults, not production secrets.
`TRUST_PROXY=false` is the default; deployments must set the exact trusted proxy topology and use
HTTPS. Application containers run as non-root, drop Linux capabilities, and enable
`no-new-privileges`. The migration image target is invoked explicitly with
`docker compose --profile tools run --rm migrate`;
application startup never applies schema changes.

## Data and security invariants

All untrusted input is validated at a boundary, and downstream handlers consume the parsed value.
CORS origins and infrastructure URL protocols are environment-validated. Sensitive values and raw
infrastructure failures must not enter logs or client responses; Pino redaction protects common
credential-bearing fields. Passwords use Argon2id, and authentication state is held in bounded
Redis-backed sessions rather than browser storage.

Payment amounts and fees use PostgreSQL `bigint` integer minor units. The API serializes money as
canonical decimal integer strings, and the frontend formats those strings through `BigInt`.
JavaScript floating-point arithmetic is forbidden for monetary values. Percentages are derived only
after exact integer aggregation.

Every merchant-owned record must carry an immutable merchant boundary and every data-access
operation must scope by merchant. Merchant and payment reads join through `merchant_members`, scope
by the authenticated user, and require an active merchant. IDs alone are not authorization.
Cross-merchant access is denied as not-found to avoid existence disclosure. Database policies may
supplement, but never replace, application authorization.

Payment-link management is an authenticated merchant boundary. Public link reads and checkout
initiation form a separate narrow boundary: opaque link tokens select fixed server-owned terms,
opaque checkout tokens expose only status, and PostgreSQL transactions provide idempotency and
deactivation concurrency guarantees. By default, checkout uses the local payment simulator: a
provider operation record, same-origin simulator redirect, and signed simulator events confirm
payment through the shared webhook pipeline. When `PAYMENT_PROVIDER=crypto`, checkout uses local
Anvil plus fictional mUSDC transfer evidence and confirmation thresholds. When
`PAYMENT_PROVIDER=stripe`, checkout uses Stripe-hosted Checkout; only signed webhook verification
or explicit reconciliation may confirm those payments. See [database.md](database.md),
[payments.md](payments.md), [payment-links.md](payment-links.md),
`payment-simulator.md`, [crypto-payments.md](crypto-payments.md),
[stripe.md](stripe.md), [analytics.md](analytics.md), [financial-insights.md](financial-insights.md),
[authentication.md](authentication.md), and [security.md](security.md).

## Testing strategy

Unit and HTTP tests use injected dependencies and must leave no sockets or clients open. A separate
real-infrastructure suite is safety-gated to PostgreSQL database names ending in `_test` and
non-default Redis database indexes. CI runs that suite in an isolated job with PostgreSQL 17 and
Redis 8. CI also gates formatting, linting, type checking, unit tests, application builds,
dependency audits, production image builds, and image scans. Critical or high dependency/image
findings fail CI; lower findings remain visible and require documented assessment.

The current accepted residual dependency risk is
[`GHSA-67mh-4wv8-2f99`](https://github.com/advisories/GHSA-67mh-4wv8-2f99), a moderate advisory in
the development-only `drizzle-kit` esbuild loader chain. FlowLedger does not expose the affected
development server, production dependencies are unaffected, and no current Drizzle Kit release
removes the path. A transitive force override was rejected because compatibility is not guaranteed.
