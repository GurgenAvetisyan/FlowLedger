# Payment links and public checkout

FlowLedger supports reusable, fixed-amount USD links for fictional sandbox checkout. The feature
creates pending payment records as a foundation for a future provider integration; it does not
collect payment credentials, move money, or infer success from browser activity.

## Lifecycle and permissions

A payment link stores a secure public token, merchant-owned reference, title, optional description,
fixed amount, expiration, creator, and timestamps. Stored state is `active | deactivated`.
`expired` is an effective state derived whenever `expires_at <= now`, so availability remains
correct without a background job.

Owners and admins may create and deactivate links. Owners, admins, and viewers may list and inspect
links for an active merchant. Every operation resolves current PostgreSQL membership and scopes the
link by merchant; client-supplied roles never influence authorization. Deactivation is idempotent,
blocks new checkout attempts, and preserves existing sessions and payments.

Amounts are limited to $1.00–$1,000,000.00. PostgreSQL stores integer minor units in `bigint`, API
contracts use decimal integer strings, and the creation form converts a decimal string with
`BigInt`. Binary floating point is not used.

## Checkout sessions

Checkout initiation creates three records in one PostgreSQL transaction:

1. A pending payment with provider `sandbox_checkout` and method `unselected`.
2. Its initial `created` payment event.
3. A checkout session with a distinct opaque public token.

The session freezes merchant, link, payment, amount, and currency. Composite foreign keys require
the snapshots to agree, and one payment can belong to only one checkout session. Sessions expire
after 30 minutes or at the payment-link expiration, whichever occurs first. Link deactivation does
not invalidate a session that was already committed; its status remains available through the
checkout token.

Pending checkouts appear in merchant transaction management. Existing analytics semantics remain
unchanged: pending records count in created-at transaction cohorts but do not contribute to
succeeded-at gross revenue, fees, or net revenue.

## Idempotency and concurrency

Checkout clients send `Idempotency-Key` using 16–128 URL-safe characters. Keys are scoped to a
payment link and protected by a database unique constraint. The API normalizes customer email and
stores a SHA-256 fingerprint of the canonical request.

- An equivalent retry returns the existing checkout and does not create another payment.
- Reusing a key with a different normalized payload returns `409`.
- An existing equivalent result remains retryable after link expiration or deactivation.
- A new key is rejected when the link is unavailable.

Checkout initiation and deactivation lock the same payment-link row. Concurrent identical requests
therefore serialize, and database uniqueness remains the final duplicate-prevention boundary. The
system does not rely on Redis locks or disabled browser buttons for correctness.

## API boundaries

Authenticated merchant endpoints:

- `GET /api/v1/merchants/:merchantId/payment-links`
- `POST /api/v1/merchants/:merchantId/payment-links`
- `GET /api/v1/merchants/:merchantId/payment-links/:linkId`
- `POST /api/v1/merchants/:merchantId/payment-links/:linkId/deactivate`

List queries support title/reference search, effective-status filtering, stable creation ordering,
and bounded offset pagination. Offset pagination is appropriate for the current portfolio workload;
very deep pages would be a reason to introduce cursor pagination.

Public endpoints:

- `GET /api/v1/public/payment-links/:token`
- `POST /api/v1/public/payment-links/:token/checkout`
- `GET /api/v1/public/checkout/:token/status`

The public link response contains only merchant display name, title, description, amount, currency,
availability, and expiration. Checkout status requires the independent session token and excludes
customer email, merchant IDs, payment IDs, event history, and provider metadata. Status reads never
mutate a payment.

## Public security model

Public customers do not have merchant sessions, so authenticated CSRF is not applicable to their
checkout. Browser checkout mutation instead requires an allowlisted `Origin`, JSON content type,
strict Zod input validation, and an idempotency header. Redis-backed limits use HMAC-derived
client-address and token keys and fail closed. Link and status reads are also bounded.

Tokens are generated from 24 cryptographically secure random bytes and encoded as 32-character
base64url strings. Link tokens and checkout tokens are independent. Pino redacts tokens,
idempotency keys, and customer email, and token-bearing URL segments are sanitized before logging.
The frontend builds checkout URLs from its configured browser origin; the API does not trust a
request `Host` header to construct them.

Authenticated mutations continue to require a valid session, current merchant permission,
allowlisted origin, JSON content type, and synchronizer CSRF token.

## User experience

The merchant page provides search, status filtering, pagination, copy/open actions, role-aware
creation, and deactivation confirmation. Narrow screens use cards without horizontal overflow.
Public `/pay/:token` and `/checkout/:token/status` routes bypass dashboard authentication and use a
dedicated responsive layout. They accurately explain the sandbox boundary and never render a card
form or imply that a real transfer completed.

The browser generates one idempotency key for a logical checkout attempt and preserves it across
network retries. A successful initiation navigates to the independent status URL. Status refresh is
manual and bounded rather than aggressively polled.

![Merchant payment-link management](screenshots/payment-links-desktop.png)

![Mobile public sandbox checkout](screenshots/public-checkout-mobile-375.png)

![Pending mobile checkout status](screenshots/checkout-status-pending-mobile-375.png)

## Limitations

Only fixed USD amounts are supported. Variable pricing, quantities, discounts, subscriptions,
recurring billing, refunds, settlements, provider webhooks, and payment credential collection are
not implemented. No normal checkout action can produce a succeeded payment; only a future
authenticated provider integration may authoritatively advance status.
