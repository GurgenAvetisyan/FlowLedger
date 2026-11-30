# FlowLedger

FlowLedger is a portfolio-grade fintech SaaS project for exploring merchant financial operations.
It is a learning and demonstration project, not a production-ready financial platform. Phase 1
provides application, infrastructure, quality, and observability foundations; Phase 2 adds the
frontend UI foundation without introducing business functionality.

## Technology stack

- React 18, TypeScript, Vite, Tailwind CSS, shadcn/ui conventions, Radix UI, and TanStack Query
- Express, Zod, Pino, Helmet, and CORS
- PostgreSQL with Drizzle ORM and Redis
- Vitest, Supertest, and React Testing Library
- pnpm workspaces, Docker Compose, ESLint, Prettier, and GitHub Actions

## Architecture

FlowLedger is a modular monolith in a pnpm workspace:

- `apps/web` owns browser presentation and server-state orchestration.
- `apps/api` owns HTTP, configuration, and infrastructure lifecycles.
- `packages/shared` owns intentionally shared runtime-validated transport contracts.
- `docs` records architectural decisions and engineering constraints.

Application dependencies point toward shared contracts; the applications do not import each other.
See [docs/architecture.md](docs/architecture.md) for decisions and trade-offs.

## Prerequisites

- Node.js 24 (verified with 24.5.0)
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

Start the complete hot-reload development stack:

```sh
cp .env.example .env
docker compose up --build
```

Open `http://localhost:4173`. PostgreSQL and Redis remain on Docker's internal network and use named
volumes. Only web (`WEB_PORT`, default `4173`) and API (`API_PORT`, default `3001`) are published.
Development credentials are parameterized defaults and must never be reused in production.
Application containers run without root privileges, drop Linux capabilities, and enable
`no-new-privileges`. PostgreSQL and Redis availability does not block API startup.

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
- `pnpm test` — run all automated tests
- `pnpm audit` — fail for unresolved high or critical advisories across all dependencies
- `pnpm audit:prod` — apply the same policy to production dependencies
- `pnpm --filter @flowledger/api db:generate` — generate Drizzle migrations
- `pnpm --filter @flowledger/api db:migrate` — apply Drizzle migrations

## Environment variables

Copy `.env.example` to `.env`. Key values include application ports, `CORS_ORIGINS`, infrastructure
URLs, bounded connection/operation/shutdown durations, and Redis reconnect limits. The API requires
PostgreSQL and Redis-specific URL protocols and validates all values at startup. Never commit `.env`
or real credentials.

## Lifecycle and security controls

- `/api/v1/health` reports process liveness independently of infrastructure.
- `/api/v1/ready` returns 503 when PostgreSQL or Redis is unavailable or exceeds its deadline.
- Redis connection and reconnection attempts are bounded; errors are logged without raw details.
- CORS uses an explicit origin allowlist, and Pino redacts credential-bearing fields.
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

Run `pnpm test`. Tests cover shared contract validation, API environment validation, liveness,
healthy and degraded readiness behavior, sanitized errors, and the frontend connection state.
Infrastructure is mocked in automated tests.

## Current status

Phase 2 provides a responsive merchant workspace shell, accessible light/dark theming, reusable
Radix-based UI primitives, complete route structure, deterministic integer-minor-unit dashboard
previews, and frontend behavior tests. See [docs/design-system.md](docs/design-system.md). The API
and infrastructure behavior remain unchanged from Phase 1B.

## Known limitations

Authentication, authorization, merchant domains, payment processing, cryptocurrency support, AI,
queues, and production deployment are intentionally absent. There are no business database schemas.
Operational readiness is dependency-level only. Dashboard values and account details are static,
deterministic sandbox previews and do not represent real users, merchants, or transactions.
