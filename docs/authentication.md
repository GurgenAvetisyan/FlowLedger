# Authentication

FlowLedger uses email/password authentication with server-side Redis sessions. Browser requests
use relative `/api` URLs and include the session cookie; no token or password is stored in browser
storage.

## Endpoints

- `GET /api/v1/auth/csrf` creates or updates a session and returns `{ csrfToken }`.
- `POST /api/v1/auth/register` creates a user, merchant, and owner membership, then establishes a
  session.
- `POST /api/v1/auth/login` verifies credentials and establishes a session.
- `POST /api/v1/auth/logout` revokes the current session.
- `GET /api/v1/auth/me` returns the current public user and memberships.
- `GET /api/v1/merchants` returns memberships available to the current user.
- `GET /api/v1/merchants/:id` returns one active, membership-scoped merchant.
- `GET /api/v1/health` reports process liveness; `GET /api/v1/ready` checks PostgreSQL and Redis.

Registration accepts normalized email, a 12–128-character password, first and last names, and a
merchant name. User, merchant, and owner membership creation is one database transaction. That
transaction commits before session establishment. If Redis session creation then fails, the API
returns `503 Authentication unavailable`, but the account remains committed and can be accessed by
a later login.

Login returns one generic `401 Invalid email or password` for an unknown email, invalid password,
or inactive account. A dummy hash is verified for unknown accounts to reduce account-enumeration
timing differences.

## Passwords and sessions

Passwords are hashed with Argon2id (`algorithm: 2`) using 19,456 KiB memory, two iterations, one
lane, and a 32-byte output. Passwords and hashes must never be logged.

Successful registration and login call session regeneration before setting `userId`, preventing
session fixation. Sessions are stored under the Redis prefix `flowledger:session:`. The configured
`SESSION_TTL_MS` defaults to eight hours, is bounded from one minute to 30 days, and drives both
cookie expiry and Redis TTL. Rolling sessions refresh both while active.

The cookie is named `flowledger.sid` and is `HttpOnly`, `SameSite=Lax`, and scoped to `/`. It is
`Secure` when `NODE_ENV=production`. Production therefore requires HTTPS. `TRUST_PROXY` defaults
to `false`; behind a reverse proxy, configure the exact hop count so Express derives client IP and
secure-request state only from trusted infrastructure. Never set broad proxy trust without a
verified topology.

Logout destroys the Redis session before clearing the cookie. If revocation fails, logout returns
`503 Authentication unavailable` and does not report success or clear the cookie; the session may
still be valid and the caller should retry. Removing a merchant membership takes effect on the next
membership-scoped request. Disabling a user makes `/auth/me` return `403`, although global
revocation of every session for that user is not implemented.

## CSRF and login throttling

State-changing auth requests use a synchronizer token obtained from `/auth/csrf`. The server also
requires an `Origin` exactly present in `CORS_ORIGINS` and `Content-Type: application/json`.
Missing/untrusted origins return `403`, non-JSON input returns `415`, and invalid CSRF tokens are
rejected. CORS allows credentials only for configured origins. These controls are complementary;
`SameSite=Lax` is not treated as the sole CSRF defense.

Login rate limiting is an atomic Redis fixed window, defaulting to ten attempts per 15 minutes.
Both client IP and normalized account email counters are incremented. Redis keys contain
HMAC-SHA-256 digests keyed by `SESSION_SECRET`, not raw IPs or emails. Exceeding either counter
returns `429`; Redis timeout, malformed response, or outage fails closed with `503`.

The authenticated workspace contains fictional sandbox dashboard metrics, transaction examples,
and product routes marked as unavailable. Authentication and merchant memberships are real API
boundaries; the dashboard is not a transaction or payment system.
