# Payments

FlowLedger stores fictional sandbox payments as a domain foundation for merchant analytics and
transaction inspection. It does not create, capture, refund, settle, or externally process
payments.

## Data model and monetary precision

Each payment belongs to one merchant and has a globally unique public reference, exact amount and
fee in integer minor units, three-letter currency, status, method, provider identifier, optional
fictional customer details, and timezone-aware timestamps. PostgreSQL `bigint` supports values
beyond JavaScript's safe integer range. Public API contracts therefore serialize amount, fee, and
net amount as canonical nonnegative decimal integer strings. Browser formatting uses `BigInt`;
money is never converted through binary floating point.

Database checks require a positive amount, a nonnegative fee no greater than the amount, validated
currency/reference/provider shapes, and a completion timestamp exactly when status is `succeeded`.
No card number, CVV, private key, provider secret, or payment credential is stored.

## Status transitions

Supported statuses are `pending`, `processing`, `succeeded`, `failed`, and `expired`.

- `pending` may become `processing`, `succeeded`, `failed`, or `expired`.
- `processing` may become `succeeded`, `failed`, or `expired`.
- `succeeded`, `failed`, and `expired` are terminal.

An internal transition locks the payment row, verifies the current state, performs a conditional
update, and appends a `status_changed` event in one database transaction. Concurrent terminal
transitions are serialized; only the first valid transition can commit. Public mutation endpoints
are intentionally absent.

## Read APIs

- `GET /api/v1/merchants/:merchantId/payments`
- `GET /api/v1/merchants/:merchantId/payments/:paymentId`
- `GET /api/v1/merchants/:merchantId/payments/:paymentId/events`

The list supports reference/customer search, status, payment method, currency, half-open UTC date
range, amount or creation-time sorting, and bounded server-side pagination. Sort fields are
allowlisted. Offset pagination is intentionally used for the portfolio workload; deterministic ID
ordering stabilizes equal sort values, but deep pages are less efficient than cursor pagination.

Every endpoint validates identifiers, resolves current PostgreSQL membership, rejects suspended
merchants, and scopes records by merchant at the query boundary. Cross-tenant payment identifiers
are returned as not found.

![Payment details and status history](screenshots/payment-details-desktop.png)

## Sandbox seed

After applying migrations, select one existing active development merchant:

```sh
NODE_ENV=development \
DATABASE_URL=postgresql://... \
SANDBOX_MERCHANT_ID=<merchant-uuid> \
pnpm --filter @flowledger/api db:seed:sandbox
```

The command refuses production execution, requires an explicit merchant target, and inserts
fictional `pay_demo_*` records with `sandbox` as the provider. References include a deterministic
merchant namespace, so repeated runs preserve existing records and add history only for newly
inserted payments while another explicit merchant can be seeded independently. It never seeds
every merchant or overwrites other payments. Merchants without records receive true zero analytics
and empty transaction states.
