# FlowLedger

FlowLedger is a portfolio fintech SaaS application for exploring secure merchant workspace
architecture. It provides account registration, Redis-backed sessions, merchant memberships,
database-backed payment analytics, transaction inspection, reusable payment links, public checkout
initiation, a default self-contained local payment simulator, optional Stripe test-mode hosted
Checkout with signed webhooks, an optional local Anvil crypto checkout with fictional mUSDC,
deterministic financial insights and anomaly monitoring with an optional local/external LLM
assistant, and Redis-backed BullMQ workers for payment reconciliation and insight refresh in a
TypeScript modular monolith.

The project is a learning and demonstration system, not a production-ready financial platform.
Default simulator payments are explicitly fictional. Optional Stripe test-mode charges are still not
live money movement. Optional local crypto payments use Anvil and a fictional ERC-20 with no real
value. Default financial insights run deterministically via rules (`rules` mode, not an LLM);
optional LLM narration supports local Ollama or configured OpenAI-compatible endpoints without
giving models database or mutation access. Connect, mainnet/public-testnet crypto, real USDC, and
custody are not implemented.

## Current functionality

- Email and password registration and login with Argon2id password hashing
- Server-side Redis sessions with rotation, expiry, revocation, and secure cookie settings
- CSRF protection, trusted-origin validation, credentialed CORS, and distributed login throttling
- PostgreSQL users, merchants, and role-bearing merchant memberships
- Membership-scoped merchant reads that prevent cross-tenant access
- Responsive authenticated workspace with light, dark, and system themes
- Merchant-scoped dashboard analytics with exact integer-minor-unit calculations
- Searchable, filterable, sortable, paginated sandbox transactions with status history
- Role-aware payment-link management with fixed USD amounts and effective expiration
- Unauthenticated checkout initiation with PostgreSQL-backed idempotency
- Default local payment simulator with labelled test scenarios and signed simulator events
- Optional Stripe test-mode hosted Checkout, signed webhooks, and bounded reconciliation
- Optional local Anvil crypto checkout with fictional mUSDC, confirmation tracking, and credential-free demo transfers
- Merchant-scoped Financial Insights with rolling Median/MAD anomaly detection, canonical evidence facts, default credential-free rules mode (not an LLM), optional Ollama / OpenAI-compatible providers, Redis caching/rate limits, and an evidence-grounded Assistant UI
- Platform-operator AI Operations Agent with an allowlisted read-only diagnostic tool registry, bounded multi-step tool-calling loop, closed operational claim grounding, auditable execution traces, human-operated runbooks, default deterministic `rules` mode, optional local Ollama / OpenAI-compatible tool-calling, and a dedicated Operations Console UI
- BullMQ background workers for reconciliation sweeps, checkout expiration, fee sync, insight refresh sweeps, operations investigations, and recovery
- Development-only, idempotent fictional payment seed workflow
- Independent liveness and dependency-readiness endpoints

## Technology stack

- React 18, TypeScript, Vite, Tailwind CSS, shadcn/ui conventions, Radix UI, and TanStack Query
- Express, Zod, Pino, Helmet, and CORS
- PostgreSQL with Drizzle ORM and Redis
- Vitest, Supertest, and React Testing Library
- pnpm workspaces, Docker Compose, ESLint, Prettier, and GitHub Actions

## Architecture

FlowLedger is a modular monolith in a pnpm workspace:

- `apps/web` owns browser presentation and server-state orchestration.
- `apps/api` owns HTTP, configuration, background workers, and infrastructure lifecycles.
- `packages/shared` owns intentionally shared runtime-validated transport contracts.
- `docs` records architectural decisions and engineering constraints.

Application dependencies point toward shared contracts; the applications do not import each other.
See [docs/architecture.md](docs/architecture.md) for decisions and trade-offs.

## Interface

![Merchant analytics dashboard](docs/screenshots/merchant-dashboard-desktop.png)

![Mobile transaction management](docs/screenshots/transactions-mobile-375.png)

![Merchant payment-link management](docs/screenshots/payment-links-desktop.png)

## Prerequisites

- Node.js 24 (CI uses 24.22.3)
- pnpm 10.34.9, managed through Corepack
- Docker with Docker Compose

## Local development

```sh
cp .env.example .env
corepack enable
pnpm install
pnpm dev
```

Application-only development expects separately reachable PostgreSQL and Redis instances. Update
`DATABASE_URL` and `REDIS_URL` because the example values use Docker-internal service names. The
browser requests relative `/api` paths, which Vite proxies to `API_TARGET`.

## Docker setup

The default Compose path is self-contained. No Stripe account or external payment credentials are
required:

```sh
git clone <repository-url>
cd FlowLedger
cp .env.example .env
docker compose up --build -d
docker compose --profile tools run --rm migrate
```

Open `http://localhost:4173`. Create an account, add a payment link, open the public `/pay/:token`
URL, and continue into the local simulator checkout to exercise succeed/fail/pending/expire
scenarios. Simulated payments appear in the merchant dashboard and transaction history as
`local_simulator` records.

The default stack runs `web`, `api`, `worker`, `postgres`, and `redis`. PostgreSQL and Redis remain
on Docker's internal network and use named volumes. Redis uses AOF persistence and
`maxmemory-policy=noeviction` for BullMQ safety. Web and API bind to `127.0.0.1` by default;
`WEB_HOST`, `API_HOST`, `WEB_PORT`, and `API_PORT` can override the published addresses and ports.
The worker reuses the API image, publishes no ports, and writes a local health file for Compose
checks. The Compose `SESSION_SECRET` fallback is a visible development-only value, and
`TRUST_PROXY` safely defaults to `false`. Set a random secret and an exact proxy hop count for any
shared or deployed environment. Application containers run without root privileges, drop Linux
capabilities, and enable `no-new-privileges`. Application startup never migrates; use the migrate
profile command above after the database is healthy. See
[docs/background-jobs.md](docs/background-jobs.md) for queue semantics and recovery guarantees.

Optional local crypto mode uses the Compose `crypto` profile (Anvil on loopback
`127.0.0.1:8545`) plus a Mock USDC deploy step. See
[docs/crypto-payments.md](docs/crypto-payments.md).

Optional local LLM narration uses the Compose `ai` profile (`ollama/ollama:0.40.19` with no public
host port) and a separate `ollama pull` step, while default startup uses deterministic `rules` mode
without model downloads or API credentials. See
[docs/financial-insights.md](docs/financial-insights.md).

Production image targets can be built independently:

```sh
docker build --target production -f apps/api/Dockerfile -t flowledger-api:local .
docker build --target production -f apps/web/Dockerfile -t flowledger-web:local .
```

## Commands

- `pnpm dev` — run shared compilation and both applications in watch mode
- `pnpm build` — build shared contracts and both applications
- `pnpm lint` — lint all workspace packages
- `pnpm format` / `pnpm format:check` — write or verify formatting
- `pnpm typecheck` — run strict TypeScript checks
- `pnpm test` — run unit, component, and HTTP tests
- `pnpm test:integration` — run isolated tests against real PostgreSQL and Redis
- `pnpm audit` — fail for unresolved high or critical advisories across all dependencies
- `pnpm audit:prod` — apply the same policy to production dependencies
- `pnpm --filter @flowledger/api db:generate` — generate Drizzle migrations
- `pnpm --filter @flowledger/api db:migrate` — apply Drizzle migrations
- `pnpm --filter @flowledger/api db:seed:sandbox` — seed an explicitly selected development merchant

## Environment variables

Copy `.env.example` to `.env`. Key values include application ports, `CORS_ORIGINS`, infrastructure
URLs, bounded connection/operation/shutdown durations, and Redis reconnect limits. The API requires
PostgreSQL and Redis-specific URL protocols and validates all values at startup. Never commit `.env`
or real credentials. `SESSION_SECRET` must contain at least 32 characters. Keep `TRUST_PROXY=false`
without a trusted reverse proxy; behind one, configure the exact hop count and terminate HTTPS
before enabling production Secure cookies. `CHECKOUT_RATE_LIMIT_WINDOW_MS` and
`CHECKOUT_RATE_LIMIT_MAX` bound public link and checkout traffic. `PAYMENT_PROVIDER` defaults to
`simulator`. Set `PAYMENT_PROVIDER=stripe` with Stripe test-mode secrets only when exercising the
optional Stripe integration, or `PAYMENT_PROVIDER=crypto` for local Anvil mUSDC checkout. See
[docs/payment-simulator.md](docs/payment-simulator.md), [docs/crypto-payments.md](docs/crypto-payments.md),
and [docs/stripe.md](docs/stripe.md).

## Lifecycle and security controls

- `/api/v1/health` reports process liveness independently of infrastructure.
- `/api/v1/ready` returns 503 when PostgreSQL or Redis is unavailable or exceeds its deadline.
- Redis connection and reconnection attempts are bounded; errors are logged without raw details.
- CORS uses an explicit origin allowlist, and Pino redacts credential-bearing fields.
- Authentication uses Argon2id password hashes, rotating server-side sessions, synchronizer-token
  CSRF checks, trusted origins, JSON-only state changes, and fail-closed Redis rate limits.
- Public checkout mutations use trusted-origin and JSON checks, separate Redis-backed throttling,
  opaque tokens, and database idempotency without requiring a merchant session.
- Merchant reads are membership-scoped at the repository boundary; IDs are never authorization.
- Graceful shutdown is idempotent and bounded.
- CI uses frozen dependencies, fails on critical/high advisories, builds production images, and
  scans both images for critical/high vulnerabilities.

One moderate development-only advisory remains:
[`GHSA-67mh-4wv8-2f99`](https://github.com/advisories/GHSA-67mh-4wv8-2f99) through
`drizzle-kit > @esbuild-kit/esm-loader > @esbuild-kit/core-utils > esbuild`. It affects an optional
development-server exposure; FlowLedger invokes Drizzle Kit only as a local migration CLI and does
not expose that server. No current Drizzle Kit release removes the dependency path. CI continues to
surface moderate advisories while failing on high and critical findings.

## Testing

`pnpm test` runs the isolated unit and HTTP suites. For real infrastructure, provide a dedicated
PostgreSQL database whose name ends in `_test` and a non-default Redis database index:

```sh
TEST_DATABASE_URL=postgresql://flowledger:flowledger_dev@127.0.0.1:5432/flowledger_test \
TEST_REDIS_URL=redis://127.0.0.1:6379/1 \
SESSION_SECRET=test-only-session-secret-at-least-32-characters \
pnpm test:integration
```

The integration suite resets the test database's `public` schema; never point it at development or
production data. See [docs/database.md](docs/database.md), [docs/payments.md](docs/payments.md),
[docs/analytics.md](docs/analytics.md), [docs/authentication.md](docs/authentication.md), and
[docs/payment-links.md](docs/payment-links.md), [docs/payment-simulator.md](docs/payment-simulator.md),
[docs/stripe.md](docs/stripe.md), and [docs/security.md](docs/security.md).

To populate one authorized development merchant with fictional records:

```sh
NODE_ENV=development \
SANDBOX_MERCHANT_ID=<merchant-uuid> \
pnpm --filter @flowledger/api db:seed:sandbox
```

The command requires an explicit merchant, refuses production execution, and leaves existing
payments unchanged when repeated.

## Product boundaries and roadmap

Authentication, merchant memberships, payment records, dashboard metrics, charts, transaction
filters, payment history, payment links, checkout sessions, and the local payment simulator use the
API and PostgreSQL. Included payment records are fictional unless an operator separately configures
and verifies Stripe test mode. See [docs/design-system.md](docs/design-system.md).

Optional Stripe test-mode setup is documented in [docs/stripe.md](docs/stripe.md). Optional local
Anvil crypto checkout is documented in [docs/crypto-payments.md](docs/crypto-payments.md).
Deterministic financial insights and optional AI provider setup are documented in
[docs/financial-insights.md](docs/financial-insights.md). Planned product areas include full
customer CRM management, mainnet/public-testnet crypto, live Stripe operations, and Connect/payouts.
They require separate domain models, threat analysis, authorization rules, and integration design
before implementation.

## Known limitations

Email verification, password recovery, MFA, account recovery, audit events, secret/key rotation,
production secret management, operational monitoring, backup automation, production deployment,
Stripe Connect, live charges, refunds, payouts, and card collection inside FlowLedger are not
implemented. The default simulator proves local checkout, signed events, idempotency, and merchant
visibility; it is not Stripe end-to-end verification. With `PAYMENT_PROVIDER=stripe`, payment
confirmation still depends on signed webhook or explicit reconciliation rather than browser
redirects. FlowLedger must not be used as a production financial platform.
