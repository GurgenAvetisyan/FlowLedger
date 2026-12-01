# Stripe Checkout Integration

FlowLedger supports optional Stripe-hosted Checkout in test mode. The integration creates a
provider Checkout Session for an existing pending payment, verifies signed webhooks against the
raw request body, and reconciles authoritative Stripe state into FlowLedger payment records.

This remains a portfolio sandbox. A single Stripe test account is used for demonstration and does
not represent separate merchant settlement accounts, Connect onboarding, payouts, refunds, or live
charges.

Official references:

- [Checkout Sessions](https://docs.stripe.com/api/checkout/sessions/create)
- [Webhook signatures](https://docs.stripe.com/webhooks)
- [Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Fulfill Checkout orders](https://docs.stripe.com/payments/checkout/fulfill-orders)

## Configuration

The default payment provider is the local simulator (`PAYMENT_PROVIDER=simulator`). Stripe remains
optional and is selected only with test-mode credentials:

| Variable                           | Purpose                                                 |
| ---------------------------------- | ------------------------------------------------------- |
| `PAYMENT_PROVIDER`                 | Set to `stripe` to select Stripe test-mode Checkout     |
| `STRIPE_ENABLED`                   | Compatibility alias that selects Stripe when `true`     |
| `STRIPE_SECRET_KEY`                | Test secret key (`sk_test_...`)                         |
| `STRIPE_WEBHOOK_SECRET`            | Endpoint signing secret (`whsec_...`)                   |
| `STRIPE_ACCOUNT_ID`                | Optional expected `acct_...` account boundary           |
| `PUBLIC_APP_URL`                   | Trusted application origin used for success/cancel URLs |
| `STRIPE_REQUEST_TIMEOUT_MS`        | Bounded Stripe SDK timeout                              |
| `STRIPE_NETWORK_RETRIES`           | Controlled Stripe SDK network retries                   |
| `STRIPE_WEBHOOK_TOLERANCE_SECONDS` | Signature timestamp tolerance                           |

When `PAYMENT_PROVIDER=simulator`, Stripe credentials are not required and simulator endpoints are
mounted instead. When Stripe is selected, configuration validation rejects missing settings and
live-mode secret keys. See [payment-simulator.md](payment-simulator.md) for the default demo path.

Selected SDK and API versions:

- `stripe` Node.js SDK `23.2.0`
- Pinned Stripe API version `2026-11-18.endive`

## Provider architecture

Payment-link checkout remains the application domain for:

- merchant authorization
- payment and checkout persistence
- exact amount/currency freezing
- internal idempotency

A small provider boundary under `apps/api/src/modules/payment-providers` supports:

- creating a hosted Checkout Session
- retrieving authoritative provider state
- verifying webhook signatures
- normalizing provider payment information

Stripe-specific request shaping and response validation stay inside the Stripe module. Sandbox
checkout remains available when the provider is not configured.

## Checkout creation workflow

1. Validate the public payment-link token and active merchant/link state.
2. Create or reuse the internal checkout session and pending payment under PostgreSQL idempotency.
3. Persist a `payment_provider_sessions` row in `creating` with a stable provider idempotency key.
4. Call Stripe Checkout Session creation outside the database transaction.
5. Validate amount, currency, metadata correlation, test-mode identifiers, and
   `https://checkout.stripe.com` redirect URLs.
6. Persist the provider session identifiers and return only the public redirect URL.

Checkout Sessions are created in `payment` mode with card-only acceptance, promotion codes
disabled, adaptive pricing disabled, and automatic tax disabled. Amounts are derived exclusively
from trusted database records.

## Provider idempotency and partial-failure recovery

Internal checkout idempotency remains authoritative for payment creation. Stripe calls use a
durable provider idempotency key generated before the network request.

Recovery rules:

- identical client retries reuse the same internal checkout and provider key
- connection/API ambiguity leaves the operation `indeterminate`
- definite provider rejection marks provider setup and the pending payment failed
- provider success followed by local persistence failure becomes `reconciliation_required`
- after Stripe’s roughly 24-hour idempotency retention window, FlowLedger does not blindly recreate
  a payable session

Manual recovery remains available through:

```bash
pnpm --filter @flowledger/api stripe:reconcile -- <checkout-session-uuid>
```

Automatic recovery also runs through BullMQ reconciliation and provider-recovery jobs. See
[background-jobs.md](background-jobs.md).

## Webhook authentication boundary

`POST /api/v1/webhooks/stripe` is mounted before global JSON parsing and reads the raw body for
`stripe.webhooks.constructEvent`. Merchant sessions and browser CSRF tokens are intentionally not
required because Stripe deliveries are server-to-server and authenticated by signature verification
rather than browser origin controls.

The endpoint:

- requires `Stripe-Signature`
- rejects missing, invalid, and expired signatures
- rejects live-mode events
- optionally enforces `STRIPE_ACCOUNT_ID`
- never logs signatures, secrets, checkout URLs, or customer information

## Event processing

Supported Checkout events:

- `checkout.session.completed`
- `checkout.session.expired`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`

A completed Checkout Session does not automatically imply success. FlowLedger retrieves the current
Checkout Session, confirms `payment_status`, validates amount/currency/metadata correlation, and
only then transitions the internal payment.

Durable `webhook_events` uniqueness prevents duplicate processing. Payment mutation, history
insertion, and successful event completion commit atomically. Retryable retrieval or persistence
failures leave the event unfinished so Stripe can deliver again.

## Expiration and out-of-order events

Local checkout expiration and Stripe Checkout Session expiration are aligned near 32 minutes for
Stripe-enabled checkouts, within Stripe’s supported 30-minute to 24-hour window.

Semantics:

- link deactivation or expiration blocks new checkout initiation
- already initiated provider sessions remain eligible for authoritative confirmation
- local expiration does not discard a later provider-confirmed success
- cancel/success browser redirects never mutate payment state
- confirmed success never regresses to pending, failed, or expired because an older event arrives

## Fees and analytics

Stripe fees are stored only when authoritative balance-transaction fee data is available in USD.
Otherwise `fee_status` remains `pending` and net revenue is reported as incomplete rather than as a
confirmed zero fee. Sandbox and historical fictional records use `not_applicable` or known seed
fees and are not reinterpreted as Stripe payments.

## Local Stripe CLI workflow

1. Create or open a Stripe test-mode account and copy a test secret key into a local untracked
   environment file.
2. Install and authenticate the [Stripe CLI](https://docs.stripe.com/stripe-cli).
3. Forward webhooks:

```bash
stripe listen --forward-to localhost:3001/api/v1/webhooks/stripe
```

4. Set `PAYMENT_PROVIDER=stripe` (or `STRIPE_ENABLED=true`), `STRIPE_SECRET_KEY`, the CLI webhook
   signing secret, and `PUBLIC_APP_URL`.
5. Start the API and web apps, create a payment link, open `/pay/:token`, and continue to Stripe
   Checkout.
6. Pay with Stripe’s official test card `4242 4242 4242 4242`.
7. Confirm webhook delivery, checkout status, payment history, and merchant analytics.

Automated CI uses mocked Stripe API calls and SDK test signatures and does not require Stripe
credentials. A successful mock suite is not evidence that a real Stripe test-mode payment completed.
This repository does not claim live Stripe end-to-end verification unless an operator performs the
manual steps above.
