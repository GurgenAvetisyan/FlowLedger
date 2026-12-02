import type { OperationalRunbookId, RunbookSummary } from "@flowledger/shared";

export const OPERATIONAL_RUNBOOKS: Readonly<Record<OperationalRunbookId, RunbookSummary>> = {
  payment_reconciliation_backlog: {
    id: "payment_reconciliation_backlog",
    version: "1.0.0",
    title: "Payment Reconciliation Backlog",
    symptoms: [
      "Waiting or delayed jobs elevated in the flowledger-jobs queue",
      "Pending or processing payment counts growing beyond normal settlement latency",
      "Payment operations marked reconciliation_required or awaiting fee synchronization",
    ],
    requiredEvidence: [
      "get_queue_metrics for flowledger-jobs",
      "get_payment_metrics for the affected time window",
      "get_service_health for worker heartbeat freshness and Redis/PostgreSQL health",
      "get_provider_status for active checkout provider availability",
    ],
    safeDiagnosticSteps: [
      "Inspect queue waiting, active, delayed, and failed counts using read-only queue status commands.",
      "Verify worker heartbeat freshness and confirm the background worker container is running.",
      "Check payment provider availability (simulator, Stripe test mode, or local Anvil RPC).",
      "Inspect sanitized recent error summaries for provider timeouts or database contention.",
    ],
    humanRecoveryProcedures: [
      "If the worker process is stopped or stale, restart the worker service through Docker Compose or your deployment orchestrator.",
      "If the upstream payment provider was temporarily unreachable, confirm provider recovery before triggering an operator-run reconciliation sweep.",
      "Inspect failed jobs via the read-only CLI (pnpm --filter @flowledger/api jobs:inspect) and retry verified transient failures only after root cause mitigation.",
    ],
    verificationSteps: [
      "Confirm worker heartbeat is fresh and status is ready.",
      "Confirm waiting queue depth and oldest eligible job age trend downward.",
      "Verify pending reconciliation operations and pending fee sync counts clear without duplicate ledger entries.",
    ],
    escalationCriteria: [
      "Backlog continues growing after worker health and provider connectivity are confirmed.",
      "Payments remain stuck in indeterminate or reconciliation_required states beyond operational SLA.",
      "Suspected ledger inconsistency or repeated non-transient database constraint failures.",
    ],
    knownLimitations: [
      "The Operations Agent cannot restart containers, retry jobs, or mutate payment state.",
      "All recovery actions require an authorized human operator.",
    ],
  },
  redis_connectivity_failure: {
    id: "redis_connectivity_failure",
    version: "1.0.0",
    title: "Redis Connectivity Failure",
    symptoms: [
      "Readiness endpoint reports redis as down or unavailable",
      "BullMQ queue inspection fails or returns unavailable",
      "Distributed rate limits, sessions, or AI concurrency guards fail closed with 503",
    ],
    requiredEvidence: [
      "get_service_health showing Redis unavailable",
      "get_queue_metrics showing queue inspection unavailable",
      "get_recent_errors showing Redis timeout or connection errors",
    ],
    safeDiagnosticSteps: [
      "Check Redis container or managed instance status and recent restart history.",
      "Confirm network reachability between API/worker processes and REDIS_URL.",
      "Inspect Redis memory usage and client connection limits via operator tooling.",
    ],
    humanRecoveryProcedures: [
      "Restore the Redis service or resolve the network partition without flushing persistent queue state unless approved by an incident lead.",
      "Verify API and worker processes reconnect cleanly; restart worker if BullMQ connections remain wedged.",
      "Re-check /api/v1/ready and confirm background job processing resumes.",
    ],
    verificationSteps: [
      "GET /api/v1/ready returns 200 with redis: up.",
      "Worker heartbeat updates in Redis and queue counts are readable.",
      "Session authentication and distributed concurrency limiters operate normally.",
    ],
    escalationCriteria: [
      "Redis fails to stabilize or experiences OOM evictions impacting BullMQ state.",
      "Queue metadata loss is suspected after an unclean Redis restart.",
    ],
    knownLimitations: [
      "During a Redis outage, distributed concurrency guards intentionally fail closed to protect downstream services.",
    ],
  },
  postgresql_connectivity_failure: {
    id: "postgresql_connectivity_failure",
    version: "1.0.0",
    title: "PostgreSQL Connectivity Failure",
    symptoms: [
      "Readiness endpoint reports postgres as down",
      "get_database_health fails SELECT 1 connectivity probe",
      "API requests fail with sanitized 503 service unavailable responses",
    ],
    requiredEvidence: [
      "get_service_health showing PostgreSQL unavailable",
      "get_database_health showing probe failure or pool waiting saturation",
      "get_recent_errors showing database connectivity or timeout errors",
    ],
    safeDiagnosticSteps: [
      "Verify PostgreSQL container or managed instance liveness and connection limits.",
      "Check pg.Pool waiting counts and active connections for pool exhaustion.",
      "Confirm database migrations and disk capacity via operator host tooling.",
    ],
    humanRecoveryProcedures: [
      "Restore PostgreSQL availability or resolve network/credential misconfiguration.",
      "Do not run destructive schema commands or drop tables during incident recovery.",
      "If connection pool exhaustion caused cascading timeouts, identify slow queries with read-only pg_stat_activity inspection.",
    ],
    verificationSteps: [
      "GET /api/v1/ready returns 200 with postgres: up.",
      "get_database_health probe latency returns to normal baseline and waitingCount is 0.",
      "Read and write payment flows succeed cleanly.",
    ],
    escalationCriteria: [
      "PostgreSQL fails to accept connections or enters crash recovery repeatedly.",
      "Disk saturation or WAL corruption is suspected.",
    ],
    knownLimitations: [
      "Host CPU, disk utilization, and replication lag are not observable through application-level probes and require infrastructure monitoring.",
    ],
  },
  blockchain_rpc_failure: {
    id: "blockchain_rpc_failure",
    version: "1.0.0",
    title: "Local Blockchain RPC Failure",
    symptoms: [
      "get_provider_status reports local_crypto provider as unavailable or degraded",
      "Crypto payment confirmations stall in confirming or pending states",
      "Crypto reconciliation jobs fail with RPC connectivity errors",
    ],
    requiredEvidence: [
      "get_provider_status showing local_crypto unavailable",
      "get_payment_metrics showing pending or investigation_required crypto payments",
      "get_recent_errors showing RPC timeout or chain instance mismatch errors",
    ],
    safeDiagnosticSteps: [
      "Verify whether PAYMENT_PROVIDER=crypto is configured or if crypto mode is simply not enabled.",
      "Confirm the local Anvil node is reachable at CRYPTO_RPC_URL and returns chainId 31337.",
      "Confirm the on-chain chain instance ID matches CRYPTO_CHAIN_INSTANCE_ID without resetting persistent chain volumes.",
    ],
    humanRecoveryProcedures: [
      "Restart the local Anvil service while preserving its durable state volume; do not wipe state unless intentionally resetting a disposable test environment.",
      "Verify the MockUSDC contract remains deployed at CRYPTO_TOKEN_ADDRESS.",
      "Allow the worker reconciliation sweep to re-verify pending transfer confirmations.",
    ],
    verificationSteps: [
      "get_provider_status reports local_crypto available with advancing block height.",
      "Pending crypto payments progress cleanly to confirmed/succeeded without chain identity mismatch.",
    ],
    escalationCriteria: [
      "Chain instance identity mismatch is reported against historical confirmed payments.",
      "Crypto payments remain in investigation_required state.",
    ],
    knownLimitations: [
      "FlowLedger crypto support is restricted to local Anvil (chain 31337) and fictional mUSDC tokens.",
    ],
  },
  stripe_provider_unavailability: {
    id: "stripe_provider_unavailability",
    version: "1.0.0",
    title: "Stripe Test-Mode Provider Unavailability",
    symptoms: [
      "get_provider_status reports stripe_test as unavailable or degraded",
      "Checkout session creation or fee synchronization fails for Stripe test payments",
      "Webhook reconciliation delays accumulate",
    ],
    requiredEvidence: [
      "get_provider_status distinguishing not_configured vs unavailable",
      "get_payment_metrics showing pending fee sync or reconciliation_required operations",
      "get_recent_errors showing Stripe API timeout or rate-limit categories",
    ],
    safeDiagnosticSteps: [
      "Confirm PAYMENT_PROVIDER=stripe and valid sk_test_ / whsec_ test-mode credentials are configured.",
      "Verify outbound HTTPS connectivity and Stripe test-mode status.",
      "Confirm webhook signature tolerance and clock skew are within configured limits.",
    ],
    humanRecoveryProcedures: [
      "Wait for transient Stripe test-mode API recovery; avoid manual ledger edits.",
      "If credentials rotated, update environment secrets through your secret manager and restart API/worker cleanly.",
      "Verify scheduled reconciliation and fee-sync sweeps recover pending records once connectivity returns.",
    ],
    verificationSteps: [
      "get_provider_status confirms stripe_test configured and reachable.",
      "Pending fee synchronization counts return to zero on subsequent sweep.",
    ],
    escalationCriteria: [
      "Persistent authentication failures (401/403) indicating invalid or revoked test keys.",
      "Webhook signature verification failures persisting across valid deliveries.",
    ],
    knownLimitations: [
      "Only Stripe test mode is supported; live-mode keys are rejected at configuration startup.",
    ],
  },
  stale_worker_health: {
    id: "stale_worker_health",
    version: "1.0.0",
    title: "Stale or Missing Background Worker Health",
    symptoms: [
      "get_service_health reports worker status as degraded (stale heartbeat) or unknown",
      "Queue waiting counts grow while active job count remains 0",
      "Scheduled reconciliation, checkout expiration, and fee sync sweeps stop advancing",
    ],
    requiredEvidence: [
      "get_service_health showing stale heartbeat age exceeding freshness threshold or unknown state",
      "get_queue_metrics showing waiting/delayed jobs with no active consumption",
    ],
    safeDiagnosticSteps: [
      "Inspect worker container status and logs via Docker Compose or orchestrator tooling.",
      "Verify the worker can connect to both PostgreSQL and Redis.",
      "Check whether the worker is draining during a deployment or stuck on a stalled job lock.",
    ],
    humanRecoveryProcedures: [
      "Restart the worker process if it exited or hung.",
      "If worker exited due to Redis or PostgreSQL unavailability, restore the dependency first.",
      "Inspect any investigations marked worker_interrupted and allow operators to rerun explicitly if desired.",
    ],
    verificationSteps: [
      "get_service_health reports worker healthy with heartbeat age under 30 seconds.",
      "Queued payment and operations jobs begin transitioning from waiting to active/completed.",
    ],
    escalationCriteria: [
      "Worker crash-loops repeatedly immediately after startup.",
      "OOM kills or unhandled runtime exceptions occur in worker logs.",
    ],
    knownLimitations: [
      "When worker heartbeat telemetry is absent from Redis and local health file is not shared across containers, status is reported as unknown rather than assumed healthy.",
    ],
  },
  ai_provider_degradation: {
    id: "ai_provider_degradation",
    version: "1.0.0",
    title: "AI Provider Degradation or Unavailability",
    symptoms: [
      "get_provider_status reports ollama or openai_compatible as unavailable or degraded",
      "Investigations or Financial Insights complete with deterministic rules fallback",
      "Elevated provider timeouts or concurrency rejections",
    ],
    requiredEvidence: [
      "get_provider_status showing AI provider status",
      "get_recent_errors showing provider timeout or malformed output categories",
      "get_queue_metrics for flowledger-insights and flowledger-operations",
    ],
    safeDiagnosticSteps: [
      "Verify whether AI provider mode is set to rules (default) or an optional LLM provider (ollama / openai_compatible).",
      "For local Ollama, verify the Ollama daemon is running and the configured tool-calling model is installed.",
      "Verify hardware memory/GPU contention and concurrency limits.",
    ],
    humanRecoveryProcedures: [
      "Start or restart the local Ollama service if intentionally running in ollama mode.",
      "Switch OPERATIONS_AGENT_PROVIDER=rules or INSIGHTS_PROVIDER=rules if immediate deterministic operation without LLM latency is preferred.",
      "Do not expose Ollama to public network interfaces during troubleshooting.",
    ],
    verificationSteps: [
      "get_provider_status reports ollama available (or rules mode active intentionally).",
      "Subsequent investigation completes without fallback or timeout.",
    ],
    escalationCriteria: [
      "Repeated malformed model responses or persistent timeouts even under low load.",
    ],
    knownLimitations: [
      "Deterministic rules mode remains fully functional without any LLM provider or external credentials.",
    ],
  },
  failed_background_jobs: {
    id: "failed_background_jobs",
    version: "1.0.0",
    title: "Failed Background Jobs Accumulation",
    symptoms: [
      "get_queue_metrics reports failed > 0 across payment, insights, or operations queues",
      "get_recent_errors lists failed job categories",
    ],
    requiredEvidence: [
      "get_queue_metrics showing failed job counts per queue",
      "get_recent_errors showing sanitized failed job error categories",
      "get_service_health and get_provider_status to identify underlying dependency failures",
    ],
    safeDiagnosticSteps: [
      "Identify which queue has failed jobs (flowledger-jobs, flowledger-insights, or flowledger-operations).",
      "Use read-only operator inspection (pnpm --filter @flowledger/api jobs:inspect) to review sanitized failure reasons.",
      "Correlate failure timestamps with provider, Redis, or PostgreSQL incidents.",
    ],
    humanRecoveryProcedures: [
      "Fix the underlying dependency issue before retrying any failed jobs.",
      "For payment reconciliation jobs, rely on idempotent scheduled sweeps or explicitly retry individual jobs via operator CLI.",
      "Do not flush Redis or obliterate queues.",
    ],
    verificationSteps: [
      "New jobs complete without entering failed state.",
      "Reconciliation-required payment counts decrease cleanly.",
    ],
    escalationCriteria: [
      "Jobs fail due to deterministic code or schema validation errors rather than transient dependency issues.",
    ],
    knownLimitations: [
      "The Operations Agent intentionally has no permission to retry, delete, pause, or flush queues.",
    ],
  },
  deployment_readiness_failure: {
    id: "deployment_readiness_failure",
    version: "1.0.0",
    title: "Deployment Readiness Failure",
    symptoms: [
      "API /api/v1/ready returns 503 not_ready",
      "Service health reports degraded or unavailable dependencies after a deployment",
      "Unexpected provider configuration or schema drift after rollout",
    ],
    requiredEvidence: [
      "get_service_health showing readiness check states",
      "get_deployment_info showing version, commit SHA, uptime, and active provider modes",
      "get_database_health and get_provider_status",
    ],
    safeDiagnosticSteps: [
      "Verify runtime version, build commit SHA, and uptime via get_deployment_info.",
      "Check whether PostgreSQL migrations completed before traffic cutover.",
      "Confirm required environment variables match the configured PAYMENT_PROVIDER and AI provider modes.",
    ],
    humanRecoveryProcedures: [
      "Run forward-only database migrations (pnpm --filter @flowledger/api db:migrate) if schema updates are pending.",
      "Correct invalid environment configuration and redeploy or roll back to the last known-good build.",
    ],
    verificationSteps: [
      "GET /api/v1/health returns 200 ok and GET /api/v1/ready returns 200 ready.",
      "Worker heartbeat is fresh and smoke checks pass.",
    ],
    escalationCriteria: [
      "Readiness fails to recover after verifying configuration and database connectivity.",
    ],
    knownLimitations: [
      "Build commit SHA and deployment timestamp are reported as unknown unless injected at build/deploy time.",
    ],
  },
};

export function listOperationalRunbookIds(): OperationalRunbookId[] {
  return Object.keys(OPERATIONAL_RUNBOOKS) as OperationalRunbookId[];
}

export function getOperationalRunbook(id: OperationalRunbookId): RunbookSummary {
  return OPERATIONAL_RUNBOOKS[id];
}
