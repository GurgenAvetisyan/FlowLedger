# FlowLedger Operational Runbooks

All operational runbooks are versioned (`v1.0.0`) and served read-only through the allowlisted `get_runbook` tool in `apps/api/src/modules/operations-agent/runbooks.ts`. Every recovery step below is **human-operated**; the Operations Agent never executes infrastructure or ledger mutations automatically.

## Runbook Registry

### 1. `payment_reconciliation_backlog` — Payment Reconciliation Backlog

- **Symptoms**: Waiting or delayed jobs elevated in `flowledger-jobs` (`>= 10` waiting or `>= 120s` oldest waiting age), growing pending/processing payments, or operations in `reconciliation_required` / `pending` fee sync.
- **Required Evidence**: `get_queue_metrics`, `get_payment_metrics`, `get_service_health`, `get_provider_status`.
- **Safe Diagnostics**: Check queue depth and oldest eligible job age; verify worker heartbeat freshness; verify active payment provider availability; inspect sanitized recent errors.
- **Human Recovery**: Restart stopped/stale worker via Docker Compose or orchestrator; confirm upstream provider recovery; inspect failed jobs with `pnpm --filter @flowledger/api jobs:failed` before retrying verified transient failures.
- **Verification**: Worker heartbeat `< 30s`, waiting count decreasing, reconciliation-required count returning to `0` with no duplicate ledger entries.
- **Escalation**: Backlog continues growing after healthy worker + provider confirmation, or repeated database constraint errors occur.

### 2. `redis_connectivity_failure` — Redis Connectivity Failure

- **Symptoms**: `/api/v1/ready` reports `redis: down`, queue metrics return `unavailable`, distributed rate limits/concurrency guards fail closed (`503`).
- **Required Evidence**: `get_service_health`, `get_queue_metrics`, `get_recent_errors`.
- **Safe Diagnostics**: Inspect Redis container health, network reachability, and memory pressure.
- **Human Recovery**: Restore Redis without flushing queue state unless explicitly approved; restart worker if BullMQ connections remain wedged.
- **Verification**: `/api/v1/ready` returns `200` with `redis: up`; worker heartbeat updates in Redis.
- **Escalation**: Recurring Redis OOM evictions or queue state loss after unclean shutdown.

### 3. `postgresql_connectivity_failure` — PostgreSQL Connectivity Failure

- **Symptoms**: `/api/v1/ready` reports `postgres: down`, `get_database_health` fails `SELECT 1` probe, API returns sanitized `503`.
- **Required Evidence**: `get_service_health`, `get_database_health`, `get_recent_errors`.
- **Safe Diagnostics**: Verify PostgreSQL service liveness, `pg.Pool` `waitingRequests`, connection limits, and host disk space.
- **Human Recovery**: Restore PostgreSQL connectivity or fix credentials; never run destructive schema commands during recovery.
- **Verification**: `/api/v1/ready` returns `200` with `postgres: up` and `waitingRequests: 0`.
- **Escalation**: Repeated crash recovery, disk saturation, or suspected WAL corruption.

### 4. `blockchain_rpc_failure` — Local Blockchain RPC Failure

- **Symptoms**: `get_provider_status` reports `local_crypto` as `unavailable`/`degraded`; crypto payments stall in `confirming` or `investigation_required`.
- **Required Evidence**: `get_provider_status`, `get_payment_metrics`, `get_recent_errors`.
- **Safe Diagnostics**: Confirm `PAYMENT_PROVIDER=crypto` is intentionally active, Anvil responds on `CRYPTO_RPC_URL` with chain ID `31337`, and on-chain chain instance ID matches `CRYPTO_CHAIN_INSTANCE_ID`.
- **Human Recovery**: Restart local Anvil while preserving its durable state volume; verify MockUSDC deployment; allow scheduled reconciliation sweep to confirm pending transfers.
- **Verification**: `get_provider_status` reports `local_crypto: available` with advancing block number.
- **Escalation**: Chain instance identity mismatch against confirmed historical payments.

### 5. `stripe_provider_unavailability` — Stripe Test-Mode Provider Unavailability

- **Symptoms**: `stripe_test` reported `unavailable`/`degraded`, checkout session creation or fee synchronization failing.
- **Required Evidence**: `get_provider_status` (distinguishing `not_configured` from `unavailable`), `get_payment_metrics`, `get_recent_errors`.
- **Safe Diagnostics**: Confirm test-mode credentials (`sk_test_`, `whsec_`), outbound HTTPS connectivity, and webhook signature tolerance.
- **Human Recovery**: Wait for transient API recovery or rotate invalid test credentials via secret management and restart cleanly; let idempotent reconciliation/fee-sync sweeps clear pending records.
- **Verification**: Pending fee sync count clears on subsequent sweep.
- **Escalation**: Persistent `401`/`403` authentication or signature verification failures.

### 6. `stale_worker_health` — Stale or Missing Background Worker Health

- **Symptoms**: `get_service_health` reports worker `degraded` (heartbeat `> 30s` old) or `unknown`; waiting jobs grow while active jobs remain `0`.
- **Required Evidence**: `get_service_health`, `get_queue_metrics`.
- **Safe Diagnostics**: Inspect worker container status/logs, PostgreSQL/Redis reachability, and stalled job locks.
- **Human Recovery**: Restart worker service after confirming Redis and PostgreSQL availability; review any `worker_interrupted` investigations and rerun explicitly if needed.
- **Verification**: Worker heartbeat age `< 30s` and queued jobs begin processing.
- **Escalation**: Worker crash-loops or OOM-kills immediately on restart.

### 7. `ai_provider_degradation` — AI Provider Degradation or Unavailability

- **Symptoms**: `ollama` or `openai_compatible` reported `unavailable`/`degraded`, investigations or Financial Insights completing with deterministic `rules` fallback, or elevated timeouts.
- **Required Evidence**: `get_provider_status`, `get_recent_errors`, `get_queue_metrics`.
- **Safe Diagnostics**: Confirm whether optional LLM mode is enabled, verify local Ollama daemon and installed model tags, and check local memory/GPU contention.
- **Human Recovery**: Start/restart local Ollama on loopback/internal network, or keep `OPERATIONS_AGENT_PROVIDER=rules` for deterministic operation. Never expose Ollama to public interfaces.
- **Verification**: `get_provider_status` reports `ollama: available` (or `rules` mode intentionally active).
- **Escalation**: Persistent malformed responses or repeated timeouts under low load.

### 8. `failed_background_jobs` — Failed Background Jobs Accumulation

- **Symptoms**: `get_queue_metrics` reports `failed > 0` across configured queues; `get_recent_errors` shows `background_job` failure categories.
- **Required Evidence**: `get_queue_metrics`, `get_recent_errors`, `get_service_health`, `get_provider_status`.
- **Safe Diagnostics**: Identify affected queue and inspect sanitized failure reasons via `pnpm --filter @flowledger/api jobs:failed`.
- **Human Recovery**: Remediate underlying dependency failure first; retry individual verified transient jobs via operator CLI (`pnpm --filter @flowledger/api jobs:retry <jobId>`). Never flush Redis or obliterate queues.
- **Verification**: New jobs succeed cleanly and reconciliation backlog drains.
- **Escalation**: Deterministic validation or application bug causing repeated failures.

### 9. `deployment_readiness_failure` — Deployment Readiness Failure

- **Symptoms**: `/api/v1/ready` returns `503 not_ready`, degraded dependencies after rollout, or unexpected runtime metadata.
- **Required Evidence**: `get_service_health`, `get_deployment_info`, `get_database_health`, `get_provider_status`.
- **Safe Diagnostics**: Verify app version, commit SHA, uptime, active provider modes, and migration state.
- **Human Recovery**: Apply pending forward-only migrations (`pnpm --filter @flowledger/api db:migrate`), fix invalid environment configuration, or roll back to the previous known-good image.
- **Verification**: `/api/v1/health` returns `200 ok`, `/api/v1/ready` returns `200 ready`, and worker heartbeat is fresh.
- **Escalation**: Readiness fails to recover after config and database verification.
