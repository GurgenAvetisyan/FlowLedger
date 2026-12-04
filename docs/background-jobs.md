# Background Jobs

FlowLedger processes durable payment recovery work through BullMQ workers backed by the existing
Redis deployment. PostgreSQL remains the authoritative source of truth for payments, checkout
sessions, provider operations, fees, and webhook outcomes. Redis stores queue state, schedules, and
short-lived simulator coordination keys; it is not a financial ledger.

Official BullMQ references:

- [Job Schedulers](https://docs.bullmq.io/guide/job-schedulers/)
- [Connections](https://docs.bullmq.io/guide/connections)
- [Retrying failing jobs](https://docs.bullmq.io/guide/retrying-failing-jobs)

## Architecture

| Component  | Responsibility                                                           |
| ---------- | ------------------------------------------------------------------------ |
| HTTP API   | Continues synchronous webhook verification and checkout initiation       |
| Worker     | Independent Node.js process that consumes BullMQ jobs                    |
| PostgreSQL | Durable financial and provider state used to rediscover recoverable work |
| Redis      | BullMQ queues/schedulers plus ephemeral simulator coordination           |

The worker reuses the API codebase and production image. It starts PostgreSQL and dedicated BullMQ
Redis connections, registers idempotent schedulers, and processes only validated job types. It does
not start Express.

## Queue configuration

- Payment queue name: `flowledger-payments`
- Insights queue name: `flowledger-insights` (isolated worker instance with `INSIGHTS_WORKER_CONCURRENCY`, ensuring AI provider delays never stall payment reconciliation)
- Operations Agent queue name: `flowledger-operations` (dedicated BullMQ worker connection with `OPERATIONS_AGENT_WORKER_CONCURRENCY`, `attempts: 1`, operator authorization revalidation, owner-safe distributed concurrency leases, and startup interruption recovery marking orphaned `running` records as `worker_interrupted`)
- Key prefix: `flowledger:bull`
- Dedicated ioredis connections for producers and workers
- Producer `maxRetriesPerRequest` is bounded so HTTP/CLI enqueue failures return quickly
- Worker connections use `maxRetriesPerRequest: null` for durable consumption
- Completed jobs retained: 100
- Failed jobs retained: 500
- Default attempts: 5 with exponential backoff starting at 5 seconds

Redis is configured with `maxmemory-policy=noeviction` and AOF persistence. Sessions, rate limits,
and BullMQ share one Redis instance with separate key namespaces. This portfolio trade-off keeps
local setup simple; a production deployment may isolate queue Redis later.

## Job types

| Job                       | Purpose                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `payment.reconcile`       | Reconcile one checkout through simulator, Stripe, or local crypto provider state                           |
| `payment.reconcile.sweep` | Discover recoverable provider operations and reconcile a bounded batch                                     |
| `checkout.expire`         | Mark elapsed checkout access expired and reconcile provider state first                                    |
| `payment.fee.sync`        | Refresh successful payments whose provider fee status is still pending (crypto fees stay `not_applicable`) |
| `provider.recover`        | Recover creating/indeterminate provider sessions through the same reconcile path                           |
| `insights.refresh`        | Refresh one merchant's `financial_insight_snapshots` record with bounded concurrency and safe fallback     |
| `insights.refresh.sweep`  | Scheduled deterministic (`rules` mode) refresh sweep across active merchants (`INSIGHTS_REFRESH_EVERY_MS`) |
| `operations.investigate`  | Run a bounded, operator-authorized read-only Operations Agent investigation (`flowledger-operations`)      |

Payloads contain internal identifiers and operational metadata only. Raw webhook bodies, customer
emails, public tokens, and credentials are never placed in Redis jobs.

## Scheduling

Workers register BullMQ Job Schedulers with `upsertJobScheduler`:

- Reconciliation sweep every 60 seconds
- Checkout expiration every 60 seconds
- Fee synchronization every 300 seconds
- Deterministic insights refresh sweep every 300 seconds (`INSIGHTS_REFRESH_EVERY_MS`, always `rules` mode—scheduled timers never invoke paid external cloud models)

Schedulers are idempotent across restarts and multiple worker instances. BullMQ produces the next
scheduled job when the previous scheduled job begins processing, so backlog slows schedule cadence
instead of accumulating unbounded duplicate sweeps.

## Delivery and recovery model

Processing is at-least-once. Financial correctness relies on PostgreSQL uniqueness constraints,
conditional updates, provider idempotency keys, webhook event deduplication, and revalidation inside
`ProviderReconciliationService`.

There is no claim of atomic commit across PostgreSQL and Redis. If enqueue fails after a durable
provider state change, the next reconciliation sweep rediscovers eligible rows from PostgreSQL. The
same rediscovery path recovers work after API restart, worker restart, temporary Redis interruption,
or temporary PostgreSQL failure.

A failed background job does not automatically mark a payment failed. Exhausted retries leave the
durable financial operation available for later sweeps or manual reconciliation.

## Checkout expiration

Expiration distinguishes local checkout access from provider payment outcome:

1. Discover pending checkout sessions whose `expires_at` has elapsed.
2. Reconcile authoritative provider state when a provider session exists.
3. Mark the checkout session expired for local access control.
4. Apply a payment `expired` transition only when safe for provider-less local records or when the
   provider itself confirms an unpaid expired outcome.

Late valid provider confirmations remain authoritative. Stripe payments are never failed solely
because a local timestamp elapsed.

## Fee synchronization

Fee sync jobs retrieve authoritative provider fee information for succeeded payments with
`fee_status = pending`. Missing fees are not invented. Gross revenue is unchanged when fees arrive;
net-revenue semantics stay incomplete until the fee is known. Simulator fees remain deterministic.

## Distributed simulator coordination

Correctness-critical simulator checkout state remains in PostgreSQL. Ephemeral multi-instance
coordination for scenario injection uses Redis keys with TTLs:

- force-create-failure flags scoped by merchant
- last signed webhook payload metadata scoped by simulator session

This prevents cross-instance loss of developer/testing scenario behavior without moving financial
state into Redis.

## Worker health and operations

Worker health is written to `/tmp/flowledger/worker-health.json` by default (override with
`WORKER_HEALTH_FILE`) for Compose health checks. Snapshots include process id and a refreshed
`updatedAt` heartbeat while the worker is ready or draining. Stale or dead-pid files are treated
as unhealthy. Worker health is separate from API `/api/v1/health` and `/api/v1/ready`.

Operational commands:

```bash
pnpm --filter @flowledger/api jobs:status
pnpm --filter @flowledger/api jobs:failed
pnpm --filter @flowledger/api jobs:retry -- <jobId>
pnpm --filter @flowledger/api jobs:health
```

There is no public BullMQ dashboard and no bulk destructive queue cleanup command.

## Docker startup

Default Compose services are `web`, `api`, `postgres`, `redis`, and `worker`. Apply schema before
depending on durable payment behavior:

```bash
cp .env.example .env
docker compose up --build -d
docker compose --profile tools run --rm migrate
```

Simulator mode requires no Stripe credentials. Local crypto mode requires Anvil plus a registered
mUSDC deployment and reconciles through the same `payment.reconcile` path using on-chain evidence
rather than provider webhooks. The worker reuses the API image and remains credential-free in the
default local simulator configuration.

## Multi-provider reconciliation rollout safety

Scheduled multi-provider reconciliation sweeps are gated behind
`JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED` (default `false`). When disabled, scheduled sweeps
remain scoped to the active checkout provider and do not escalate permanent provider errors or
unconfigured providers on historical records.

- Updating `.env` or `docker-compose.yml` environment variables requires recreating the container
  (`docker compose up -d --force-recreate worker`), not `docker compose restart worker`.
- Disabling `JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED` or stopping the scheduler halts future
  sweeps; it does **not** reverse previously committed payment or provider-session transitions in
  PostgreSQL.
