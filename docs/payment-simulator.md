# Local payment simulator

FlowLedger defaults to a self-contained local payment simulator so the portfolio demo runs from a
clone without a Stripe account, external API credentials, or runtime access to a hosted payment
service.

## Provider selection

| Variable                   | Purpose                                                                       |
| -------------------------- | ----------------------------------------------------------------------------- |
| `PAYMENT_PROVIDER`         | `simulator` (default) or `stripe`                                             |
| `PUBLIC_APP_URL`           | Trusted application origin used for simulator and Stripe redirects            |
| `SIMULATOR_WEBHOOK_SECRET` | Optional HMAC secret for signed simulator events (defaults to session secret) |
| `STRIPE_*`                 | Required only when `PAYMENT_PROVIDER=stripe`                                  |

`STRIPE_ENABLED=true` remains a compatibility switch that selects the Stripe provider and still
requires test-mode Stripe credentials.

## Capabilities

The simulator implements the shared checkout provider interface used by Stripe test mode:

- create and retrieve fictional Checkout Sessions (`cs_sim_…`)
- persist authoritative simulator state for reconciliation and idempotency
- emit signed local webhook events (`evt_sim_…`)
- apply server-trusted scenarios: succeed, fail, pending/processing, expire, duplicate delivery,
  out-of-order expire-then-pay, and a controlled next-create failure

Deterministic fictional fees use `30 + floor(amount * 2.9%)` minor units and are labeled as
simulated. Simulator payments are stored with `provider = local_simulator` and must never be
treated as real financial transfers or Stripe test-mode charges.

Authoritative simulator checkout state remains in PostgreSQL. Ephemeral multi-instance scenario
coordination (next-create failure flags and last signed event metadata) uses Redis keys with TTLs
so API and worker instances remain consistent without moving financial records into Redis.

## Webhook boundary

Simulator webhooks use the `flowledger-simulator-signature` header and an HMAC over
`timestamp.payload`. Stripe continues to use Stripe SDK raw-body `constructEvent` verification on
`/api/v1/webhooks/stripe`.

Webhook processing, event persistence, deduplication, financial validation, and transactional
state transitions are shared. Provider isolation is enforced by provider-scoped session IDs and
`payment_provider_sessions.provider`, so simulator events cannot mutate Stripe-originated payments.

Simulator HTTP endpoints are mounted only when `PAYMENT_PROVIDER=simulator`. Scenario mutations
require a trusted `Origin` from `CORS_ORIGINS`, share the public checkout Redis rate limiter, and
bind duplicate-event replay to the session named in the URL.

## Frontend

Public checkout redirects to `/simulator/checkout/:sessionId`. The page lists labelled test
scenarios and does not collect card numbers, CVC values, banking credentials, or personal financial
information. After a scenario runs, the UI refreshes the persisted backend payment status.

## Limitations

- The simulator is fictional. It does not prove Stripe network connectivity or Stripe Dashboard
  configuration.
- Optional Stripe test-mode verification is documented separately in [stripe.md](stripe.md) and is
  not claimed by the default Compose path.
- Controlled provider failures cover local ambiguous creation outcomes, not every Stripe error class.
