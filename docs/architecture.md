# FlowLedger Phase 1 Architecture

## Purpose and phase boundary

Phase 1 establishes a deployable modular-monolith foundation. It intentionally contains no domain
tables or logic for merchants, users, authentication, payments, ledgers, reporting, or AI. New
modules and architecture changes require explicit approval and documentation before implementation.

## Workspace boundaries

- `apps/web` owns browser presentation and server-state orchestration. It calls relative `/api`
  paths so the deployment edge or Vite proxy controls routing.
- `apps/api` owns HTTP concerns, environment validation, infrastructure lifecycles, and future
  application modules. App initialization is separate from the process entrypoint so dependencies
  can be injected in tests.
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

Compose exposes only web and API ports. PostgreSQL and Redis are available solely on the internal
network and persist data in named volumes. Values in `.env.example` are development defaults, not
production secrets. Compose waits only for dependency containers to start—not become healthy—and
uses the liveness endpoint for API container health. Application containers run as non-root, drop
Linux capabilities, and enable `no-new-privileges`. Writable filesystems remain necessary for
development watch output; production images contain reproducibly installed runtime artifacts.

## Data and security invariants

All untrusted input is validated at a boundary, and downstream handlers consume the parsed value
rather than the original request object. CORS origins and infrastructure URL protocols are
environment-validated. Sensitive values and raw infrastructure failures must not enter logs or
client responses; Pino redaction protects common credential-bearing fields.

When financial schemas are approved, monetary values must use PostgreSQL `numeric` with an explicit
precision and scale or integer minor units, paired with a decimal-safe application representation.
JavaScript floating-point arithmetic is forbidden for money.

When merchant-owned data is approved, every record must carry an immutable merchant boundary and
every data-access operation must scope by merchant. IDs alone are not authorization. Cross-merchant
access must be denied by construction and covered by negative tests; defense-in-depth database
policies may supplement, but never replace, application authorization.

## Testing strategy

Unit and HTTP integration tests use injected dependencies and must leave no sockets or clients open.
Operational endpoint tests cover healthy and degraded paths, configuration tests cover rejection,
and web tests assert user-visible behavior with network calls mocked. CI gates formatting, linting,
type checking, tests, application builds, dependency audits, production image builds, and image
scans. Critical or high dependency/image findings fail CI. Moderate or low findings remain visible
and require a documented exposure and remediation assessment.

The current accepted residual dependency risk is
[`GHSA-67mh-4wv8-2f99`](https://github.com/advisories/GHSA-67mh-4wv8-2f99), a moderate advisory in
the development-only `drizzle-kit` esbuild loader chain. FlowLedger does not expose the affected
development server, production dependencies are unaffected, and no current Drizzle Kit release
removes the path. A transitive force override was rejected because compatibility is not guaranteed.
