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

PostgreSQL and Redis are internal-only in Compose and retain data in named volumes. Web and API
ports bind to `127.0.0.1` by default; changing `WEB_HOST` or `API_HOST` can expose them and requires
an intentional network review. The Compose session secret and database password are development
values only. Production would require externally managed random secrets, encrypted transport,
restricted network policy, backups, and a tested response process.

## Authorization and tenant isolation

Authentication failure is `401`: no session, unknown session user, or invalid credentials.
Authorization or availability denial for a known authenticated principal is `403`: for example a
disabled user or suspended merchant. A syntactically valid merchant ID that is absent or belongs
to another tenant returns `404` to avoid confirming its existence. Invalid input is rejected by
boundary validation. Dependency failures are sanitized `503` responses.

All current roles—`owner`, `admin`, and `viewer`—may read their memberships and active merchants.
No role-dependent writes are implemented. Merchant repository queries include authenticated
`userId` and join through `merchant_members`; a merchant UUID by itself never grants access. New
merchant-owned tables and queries must carry and enforce the merchant boundary in the data-access
layer and include negative cross-merchant coverage.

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
- Preserve exact decimals or integer minor units for any future money. Binary floating point is
  forbidden for financial values.

## Known gaps

Email verification, password recovery, MFA, account recovery, audit events, session-management UI,
global per-user session revocation, cryptographic key/secret rotation, production secret
management, and operational monitoring/alerting are missing. Production backup/restore, disaster
recovery, formal privacy/compliance controls, penetration testing, and incident response are also
outside the current implementation.

Payments, cryptocurrency operations, and AI analysis are not implemented. Dashboard metrics and
transaction rows are fictional static data and must not be interpreted as processed financial
activity.
