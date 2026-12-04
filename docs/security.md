# Security

FlowLedger is a portfolio demonstration and is explicitly not production-ready. Its security
controls illustrate secure defaults; they do not constitute a completed security or compliance
program.

## Trust boundaries and threat model

The browser, request metadata, route parameters, cookies, PostgreSQL, Redis, reverse proxy, and
container/runtime configuration are trust boundaries. Primary modeled threats are credential
stuffing, account enumeration, session fixation or theft, CSRF, tenant IDOR, injection, accidental
service exposure, secret leakage, dependency compromise, and infrastructure failure.

Current mitigations include strict Zod transport validation, parameterized Drizzle queries,
sanitized errors and logs, Helmet, explicit credentialed CORS origins, Argon2id password hashing,
rotated Redis-backed sessions, synchronizer-token CSRF plus origin and JSON checks, HMAC-keyed
fixed-window login limits, bounded dependency operations, and non-root hardened containers.
Dependency audits and Trivy image scans fail CI on unresolved high or critical findings.

Public payment-link reads and checkout operations use a deliberately narrower security model than
merchant routes. They do not require a merchant session or CSRF token. Opaque random tokens,
separate Redis-backed HMAC-keyed limits, strict payload and content-type validation, trusted-origin
checks for browser mutations, bounded bodies, PostgreSQL idempotency, and sanitized no-store
status responses protect the public boundary. Link and checkout tokens, idempotency keys, and
customer email are redacted from logs.

PostgreSQL and Redis are internal-only in Compose and retain data in named volumes. Redis uses
`maxmemory-policy=noeviction` so BullMQ keys are not evicted under memory pressure. Web and API
ports bind to `127.0.0.1` by default; changing `WEB_HOST` or `API_HOST` can expose them and requires
an intentional network review. The worker publishes no ports. Background jobs contain internal
identifiers only; credentials, public tokens, webhook signatures, and customer emails are excluded
from Redis payloads and log redaction remains in force. The Compose session secret and database
password are development values only. Production would require externally managed random secrets,
encrypted transport, restricted network policy, backups, and a tested response process.

Optional local crypto mode adds Anvil RPC, on-chain deployment-identity isolation, trusted token
allowlisting, and a narrowly scoped demo signer that may use only the well-known Anvil account #0
key on allowlisted local hosts. Ambiguous broadcast outcomes are persisted and are not blindly
rebroadcast. Foundry/Anvil containers are development-only trust boundaries and are excluded from
production image attestation. See [crypto-payments.md](crypto-payments.md).

Optional Financial Insights and AI integration run strictly read-only over merchant-scoped
aggregated metrics. AI providers (`rules`, `ollama`, `openai_compatible`) receive sanitized numeric
context only—never SQL handles, shell/filesystem/HTTP tools, payment mutation APIs, PII, passwords,
session IDs, capability tokens, API keys, or raw webhook payloads. Model responses use closed
claim-ID selection validated against deterministic financial preconditions, with authoritative
conclusions rendered from server templates and any optional model note visually separated and
checked against numeric, currency, and semantic guardrails (`providers/claims.ts`,
`providers/grounding.ts`). Because prompt injection and subtle phrasing errors cannot be completely
eliminated in language models, application-level authorization, read-only context minimization,
claim precondition checks, and clearly labeled `rules` fallbacks remain the primary security
boundary. Distributed Redis concurrency limits fail closed to `rules` fallback when Redis is
unavailable so cloud LLM providers cannot be called without coordination. Remote
`openai_compatible` endpoints enforce HTTPS and require deliberate server configuration;
`OLLAMA_BASE_URL` is restricted to local/internal hosts without embedded credentials and never
receives cloud API keys; Docker Compose Ollama runs over internal networking with zero published
host ports and is never exposed through `apps/web/server.mjs`. Host-native Ollama should bind to
loopback (`127.0.0.1:11434`) rather than `0.0.0.0` unless explicit host firewall rules restrict
access to a trusted local Docker bridge. See [financial-insights.md](financial-insights.md).

The platform-operator **AI Operations Agent** (`modules/operations-agent/`) enforces a distinct
database-backed `platform_operators` authorization boundary separate from merchant memberships.
Ordinary merchant owners, admins, and viewers are denied with HTTP `403`, and operator revocation is
revalidated in background workers before execution. The agent exposes only 8 allowlisted read-only
diagnostic tools (`get_service_health`, `get_queue_metrics`, `get_payment_metrics`,
`get_recent_errors`, `get_database_health`, `get_provider_status`, `get_deployment_info`, and
`get_runbook`) with strict Zod input/output schemas, timeouts, byte caps, secret redaction,
untrusted-data delimiters, bounded concurrent batch execution, duplicate-call loop protection,
owner-safe distributed Redis concurrency limits (fail-closed on Redis outage), explicit refusal of
prohibited mutation/SQL/infrastructure/secret/escalation requests, and closed operational claim
grounding with server-rendered authoritative executive summaries and sanitized validation
diagnostics. Backend authorization, read-only tool allowlists, strict schema validation, and
parameterized read-only queries remain the primary security boundary rather than prompt instructions
or request classification. It has zero shell, arbitrary SQL, Docker socket, filesystem, external
HTTP, payment mutation, or queue-modification capabilities. In local Docker Desktop development,
`worker` attaches to `[edge, internal]` with zero published host ports so it can reach loopback
`host.docker.internal:11434` for native macOS Metal GPU Ollama inference while `postgres`, `redis`,
and `anvil` remain on `internal: true` only; production deployments should keep workers on a
deny-by-default private subnet using a dedicated internal inference network or allowlisted egress
policy rather than general bridge egress. See [operations-agent.md](operations-agent.md).

Production API and web images (`apps/api/Dockerfile`, `apps/web/Dockerfile`) base on
`node:24.22.3-alpine3.24` and run `apk upgrade --no-cache` during image builds to pull post-release
Alpine security patches (verified at 0 HIGH / 0 CRITICAL by Trivy). Upgrading OS packages at build
time trades strict bit-for-bit image reproducibility across rebuild dates for timely CVE
remediation; once upstream publishes a newer pinned `node:24.x-alpine` digest bundling those
patches, prefer updating the pinned base digest over relying on mutable `apk upgrade` layers.
Application production image scans are distinct from development-only infrastructure images
(`foundry`/Anvil and optional `ollama`).

## Authorization and tenant isolation

Authentication failure is `401`: no session, unknown session user, or invalid credentials.
Authorization or availability denial for a known authenticated principal is `403`: for example a
disabled user or suspended merchant. A syntactically valid merchant ID that is absent or belongs
to another tenant returns `404` to avoid confirming its existence. Invalid input is rejected by
boundary validation. Dependency failures are sanitized `503` responses.

All current roles—`owner`, `admin`, and `viewer`—may read their memberships, active merchants,
authorized merchant payment data, and payment links. Owners and admins may create and deactivate
links; viewers cannot. Payment repository queries include authenticated `userId`, join through
`merchant_members`, require an active merchant, and constrain records by merchant ID. A merchant,
payment, or payment-link UUID by itself never grants access.

The public checkout endpoint derives merchant, amount, currency, and initial pending status only
from the locked database row. The client cannot choose financial terms. The payment-link token
exposes no customer-specific state; checkout status requires a separately generated opaque token.
Checkout creation never implies payment success and does not collect card, bank, wallet, or secret
material.

## Operational expectations

- Keep `SESSION_SECRET` random, confidential, at least 32 characters, and distinct per environment.
  Rotation and multi-key verification are not implemented, so changing it invalidates sessions.
- Keep `TRUST_PROXY=false` unless a known reverse proxy is present; then configure the exact hop
  count. Terminate HTTPS at the trusted edge so production cookies remain Secure.
- Apply reviewed migrations explicitly. API startup does not mutate schema.
- Never send raw dependency errors, credentials, connection strings, financial details, or raw
  rate-limit identifiers to logs or clients.
- Use a database ending in `_test` and a non-default Redis DB index for `pnpm test:integration`;
  that command resets the database's `public` schema.
- Preserve `bigint` integer minor units and decimal-string API serialization for money. Binary
  floating point is forbidden for financial values.

## Known gaps

Email verification, password recovery, MFA, account recovery, audit events, session-management UI,
global per-user session revocation, cryptographic key/secret rotation, production secret
management, and operational monitoring/alerting are missing. Production backup/restore, disaster
recovery, formal privacy/compliance controls, penetration testing, and incident response are also
outside the current implementation.

Optional Stripe webhook delivery authenticates through signature verification on the raw body
rather than merchant sessions or browser CSRF. Live-mode Stripe credentials and events are rejected.
Mainnet/public-testnet cryptocurrency operations and live autonomous AI trading/financial execution
are not implemented. Without Stripe credentials, public checkout creates only a pending sandbox
record. Dashboard metrics, financial insights, and transaction rows must not be interpreted as live
financial settlement. Customer examples are fictional; raw provider credentials, card data, bank
credentials, seed phrases, and private keys are neither stored nor returned. See [stripe.md](stripe.md)
and [financial-insights.md](financial-insights.md).
