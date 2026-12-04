# FlowLedger AI Operations Agent

## Overview

The FlowLedger Operations Agent is a bounded, read-only operational investigation subsystem distinct from the merchant-facing Financial Insights assistant. It enables explicitly authorized **platform operators** to investigate runtime health, BullMQ queue backlogs, platform-wide payment operational aggregates, sanitized recent errors, PostgreSQL connectivity, provider availability, deployment metadata, and human-operated operational runbooks.

## Architectural Boundaries

The module lives under `apps/api/src/modules/operations-agent/` and preserves the modular-monolith boundary without introducing microservices, vector databases, RAG pipelines, or multi-agent orchestration:

1. **API and authorization** (`routes.ts`, `rate-limit.ts`): Express endpoints under `/api/v1/operations/*`, protected by server-side sessions, CSRF protection, trusted-origin enforcement, HMAC-keyed Redis rate limiting, and database-backed platform operator verification. `POST /api/v1/operations/investigations` returns `HTTP 202 Accepted` for syntactically valid questions (`3..1000` trimmed chars; `HTTP 400` is reserved for schema/length violations) so even prohibited-only prompts are durably recorded and audited.
2. **Investigation lifecycle and persistence** (`repository.ts`, `schema.ts`): Explicit states (`queued`, `running`, `completed`, `completed_with_fallback`, `inconclusive`, `failed`, `cancelled`, `timed_out`) persisted in PostgreSQL with conditional atomic claiming (`queued -> running`), per-execution claim-token ownership leases, nullable `authoritative_provider` persistence (`NULL` while active and for terminal investigations without a generated report, with API-boundary null derivation preserving legacy rows), and audit event logging (`operations_investigation_events`).
3. **Bounded agent execution loop** (`executor.ts`, `request-policy.ts`): Iterative loop enforcing maximum iterations, total tool calls, bounded concurrent tool batches (`maxParallelTools` concurrency per batch without silent truncation), 1-to-1 assistant/tool protocol correlation, deadline timeout, accumulated context size, tool output size, duplicate tool-call loop protection, explicit compound/mixed prohibited-request refusal/isolation (`reject_prohibited_only` finalizes as `inconclusive` with `terminationReason: "prohibited_request_rejected"`, `authoritativeProvider: "rules"`, zero tool calls, and zero LLM calls), post-tool evidence-grounding synthesis constraints, at most one bounded validation-correction synthesis attempt for recoverable grounding/schema errors, continuous mid-execution operator authorization revalidation, and `AbortSignal` cancellation with interrupted `provider_turn` duration recording.
4. **Provider boundary** (`providers/deterministic-provider.ts`, `providers/ollama-provider.ts`, `providers/openai-provider.ts`, `providers/factory.ts`): Supports default credential-free deterministic runbook-driven investigation (`rules`), optional local Ollama native `/api/chat` tool calling with JSON Schema constrained decoding (`format`) on no-tool synthesis turns (`ollama`), and optional OpenAI-compatible `/chat/completions` tool calling with `json_object` synthesis mode (`openai_compatible`), emitting stable typed `OperationsProviderError` reason codes (`provider_request_timeout`, `provider_http_*`, `provider_network_error`, `provider_malformed_response`, `provider_response_too_large`).
5. **Allowlisted tool registry** (`tools/registry.ts`, `tools/collectors.ts`): Strictly allowlisted, Zod-validated read-only diagnostic tools with pre-execution argument/scope validation, per-tool timeouts, output byte caps, secret redaction, and server-assigned evidence identifiers (`ev_<tool>_<seq>`).
6. **Operational claim grounding and report validation** (`claims.ts`, `report-validator.ts`): Closed 23-claim operational registry with deterministic per-claim evidence binding verified against collected `OperationalEvidence`, separating probe availability, telemetry coverage limitations (`missingEvidence`), and evidence sufficiency (`insufficient_evidence`). Evaluates error recency (`<=30m`) independently from global platform health and correlates errors strictly with matching subsystems. Before synthesis, `buildEvidenceSynthesisConstraints` restricts model candidates to verified `claimId -> validEvidenceIds` pairs, justified `recommendedActionIds`, and justified `relevantRunbooks`, followed by independent server-side Zod and semantic validation. Sanitized validation diagnostics (`reasonCode`, `rejectedClaims`, `rejectedEvidenceRefs`) and correction audit metadata are persisted without storing raw model output.
7. **Distributed workload protection** (`concurrency.ts`, `jobs.ts`): Dedicated BullMQ queue (`flowledger-operations`), dedicated Redis worker connection, owner-safe Lua-backed global, per-operator, and shared AI provider concurrency leases (fail-closed on Redis outage), lease-based multi-worker interruption recovery, and bounded queued-investigation rediscovery.

## Platform Operator Authorization Model

System-wide operational diagnostics are strictly separated from merchant roles (`owner`, `admin`, `viewer`):

- Ordinary merchant owners, admins, and viewers receive HTTP `403` on all `/api/v1/operations/*` endpoints and do not see the Operations navigation link in the web console.
- Public registration (`POST /api/v1/auth/register`) rejects any extra fields and never grants operator access.
- Operator grants are stored in the `platform_operators` table (`status: active | revoked`) and provisioned/revoked exclusively through the local CLI:

```bash
# Grant platform operator access to an existing active user
docker compose exec api pnpm --filter @flowledger/api ops:operator -- grant --email operator@example.com --note "Local operator"

# List platform operators
docker compose exec api pnpm --filter @flowledger/api ops:operator -- list

# Revoke platform operator access
docker compose exec api pnpm --filter @flowledger/api ops:operator -- revoke --email operator@example.com --note "Access revoked"
```

### Continuous Authorization Enforcement and In-Flight Read Semantics

- Every HTTP API endpoint (`POST /investigations`, `GET /investigations`, `GET /investigations/:id`, `POST /investigations/:id/cancel`) checks active `platform_operators` status on every request so a revoked operator cannot create new investigations or retrieve previously collected operational evidence.
- In the worker, active operator status is checked before claiming/starting a queued job, before every loop iteration, after every provider turn, before every privileged tool call, and on a 500ms background poll timer that aborts in-flight HTTP provider calls via `AbortSignal`.
- **Treatment of an already in-flight read operation at the moment of revocation**: If a read-only PostgreSQL/Redis probe or tool query has already started when revocation commits, that in-flight read runs to completion or hits its `AbortSignal` / per-tool timeout; immediately upon return, the executor revalidates authorization, discards the late output without persisting or forwarding it to the provider, denies all subsequent tool calls, and terminates the investigation as `failed` (`authorization_revoked`, `report: null`).
- **Limitations**: This minimal database-backed operator table is suitable for single-cluster or self-hosted deployments and does not replace enterprise IAM, SSO, MFA enforcement, or fine-grained approval workflows.

## Allowlisted Read-Only Tool Registry

Every model-requested tool call is treated as untrusted input and validated against strict Zod schemas (`additionalProperties: false`):

| Tool                  | Purpose                                                                                                          | Data Source                                                                                                                                                                      | Explicit Limitations                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_service_health`  | API, PostgreSQL, Redis, and per-instance worker heartbeat freshness                                              | Live `SELECT 1`, `PING`, Redis per-worker hash (`flowledger:worker:heartbeats`) + legacy fallback (`flowledger:worker:health`)                                                   | Never mounts Docker socket; reports `unknown` when absent, `degraded` if any observed worker is stale/stopped; expected replica count is unknown |
| `get_queue_metrics`   | Waiting, active, delayed, failed counts, oldest waiting age, schedulers                                          | Trusted BullMQ queues (`flowledger-jobs`, `flowledger-insights`, `flowledger-operations`)                                                                                        | Read-only; no raw job payloads; no retry/delete/flush capability                                                                                 |
| `get_payment_metrics` | Platform-wide status counts, provider failures, reconciliation-required, pending fee sync, crypto investigations | Parameterized PostgreSQL aggregate queries over bounded windows (`1h`, `24h`, `7d`, `30d`)                                                                                       | Aggregates only; no customer PII or per-merchant detail                                                                                          |
| `get_recent_errors`   | Sanitized grouped error summaries                                                                                | PostgreSQL operational events (`webhook_events`, `financial_insight_snapshots`, `crypto_transfer_evidence`), BullMQ failed job sanitized reasons, bounded API runtime error ring | Explicitly reports `partial` coverage; never reads host log files; redacts tokens, keys, emails, and connection strings                          |
| `get_database_health` | PostgreSQL `SELECT 1` probe latency and `pg.Pool` counters                                                       | Predefined read-only probe + `pg.Pool` stats                                                                                                                                     | Reports `unknown` for host CPU, disk utilization, replication lag, and backups                                                                   |
| `get_provider_status` | Safe status for `local_simulator`, `stripe_test`, `local_crypto`, `ollama`, `openai_compatible`                  | Config + non-mutating probes (`eth_blockNumber`, Ollama `/api/tags`)                                                                                                             | Distinguishes `not_configured` from outages; never creates payments or paid LLM calls                                                            |
| `get_deployment_info` | App version, commit SHA, runtime environment, provider modes, process uptime                                     | Trusted server config & process start time                                                                                                                                       | Reports `unknown` when `APP_BUILD_COMMIT` or `APP_DEPLOYED_AT` is not injected; never exposes env vars or paths                                  |
| `get_runbook`         | Structured, versioned human-operated runbook lookup                                                              | Allowlisted in-code runbook registry (`docs/operations-runbooks.md`)                                                                                                             | No filesystem or URL lookups; steps are human-operated recommendations only                                                                      |

### Worker Heartbeat Fleet Coverage

Each worker process generates a unique `workerId` (`<hostname>:<pid>:<uuid8>`) and writes its heartbeat into Redis hash `flowledger:worker:heartbeats` (alongside the backward-compatible scalar key `flowledger:worker:health`). Multiple workers never overwrite each other's identity. `get_service_health` inspects all observed heartbeats:

- `0` observed heartbeats -> `worker.status = "unknown"` (never assumed healthy).
- Any observed worker stale (`>30s`) or stopped -> `worker.status = "degraded"` (one healthy worker never masks a degraded or stale peer).
- **Explicit fleet limitation**: Because the API does not mount the Docker socket or query an orchestrator API, it cannot know the expected replica count; observing `N` healthy workers does not prove that all expected workers in an external orchestrator are healthy.

## Default Credential-Free Startup vs. Optional Profiles

### Default 5-Service Application Stack (`rules` mode)

The default stack runs five services (`postgres`, `redis`, `api`, `worker`, `web`) with zero cloud credentials, zero Ollama downloads, and no Anvil containers required:

```bash
# 1. Start the default 5-service stack in credential-free deterministic rules mode
docker compose up -d

# 2. Apply database migrations explicitly (one-shot tools profile container)
docker compose --profile tools run --rm migrate

# 3. Register a user in the web UI (http://127.0.0.1:4173) or API, then explicitly grant operator access
docker compose exec api pnpm --filter @flowledger/api ops:operator -- grant --email operator@example.com --note "Local operator"

# Optional: revoke operator access explicitly
docker compose exec api pnpm --filter @flowledger/api ops:operator -- revoke --email operator@example.com --note "Access revoked"
```

Optional profiles remain cleanly separated:

- `--profile tools`: one-shot `migrate` container.
- `--profile crypto`: optional local Anvil (`anvil`, `anvil-isolated`) blockchain containers.
- `--profile ai`: optional containerized `ollama` service.

### Optional Local Ollama Tool-Calling Mode (`ollama`)

When a local Ollama daemon is available with a tool-calling-capable model (for example `qwen2.5:7b`), set:

```bash
OPERATIONS_AGENT_PROVIDER=ollama
OPERATIONS_AGENT_MODEL=qwen2.5:7b
OLLAMA_BASE_URL=http://host.docker.internal:11434 # or http://ollama:11434 with --profile ai
```

Ollama requests use native `/api/chat` tool calling (`tools` + `message.tool_calls` + `role: "tool"` observations) with `temperature: 0`, response size caps, `AbortSignal` timeouts, and no `Authorization` header.

### Optional Cloud OpenAI-Compatible Mode and Data-Sharing Boundaries

Cloud mode (`OPERATIONS_AGENT_PROVIDER=openai_compatible`) requires explicit configuration (`OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, and `OPERATIONS_AGENT_MODEL` or `OPENAI_COMPATIBLE_MODEL`).

- All tool outputs and error strings pass through strict sanitization (`sanitizeOperationalValue`) before persistence or transmission, stripping Bearer/Authorization headers, Stripe/webhook/simulator secrets, database/Redis connection strings, 64-hex private keys, checkout tokens, and customer email addresses.
- **Privacy disclosure**: Operational diagnostics (queue depths, aggregate payment status counts, provider latency/status, sanitized error codes, deployment version/environment) may themselves be operationally sensitive even after secret and PII redaction. Only enable `openai_compatible` when sending sanitized platform operational telemetry to the configured external endpoint is explicitly permitted by your security policy.

## Execution Budgets, Concurrency, and Persistence Bounds

| Setting                                 | Default  | Description                                                                  |
| --------------------------------------- | -------- | ---------------------------------------------------------------------------- |
| `OPERATIONS_AGENT_PROVIDER`             | `rules`  | Execution mode (`rules`, `ollama`, `openai_compatible`)                      |
| `OPERATIONS_AGENT_MAX_ITERATIONS`       | `6`      | Maximum agent reasoning/tool-calling turns                                   |
| `OPERATIONS_AGENT_MAX_TOOL_CALLS`       | `8`      | Maximum executed tools per investigation                                     |
| `OPERATIONS_AGENT_MAX_PARALLEL_TOOLS`   | `2`      | Maximum concurrent tools executed per batch within a turn (never truncates)  |
| `OPERATIONS_AGENT_TIMEOUT_MS`           | `120000` | End-to-end investigation deadline (ms)                                       |
| `OPERATIONS_AGENT_PROVIDER_TIMEOUT_MS`  | `45000`  | Per-turn provider request timeout (ms)                                       |
| `OPERATIONS_AGENT_OWNERSHIP_LEASE_MS`   | `30000`  | Worker DB execution-ownership lease lifetime before stale recovery (ms)      |
| `OPERATIONS_AGENT_MAX_QUESTION_LENGTH`  | `1000`   | Maximum operator prompt length (chars)                                       |
| `OPERATIONS_AGENT_OPERATOR_CONCURRENCY` | `1`      | Concurrent investigations per operator                                       |
| `OPERATIONS_AGENT_GLOBAL_CONCURRENCY`   | `2`      | Global concurrent investigations across replicas                             |
| `OPERATIONS_AGENT_WORKER_CONCURRENCY`   | `1`      | BullMQ worker concurrency on `flowledger-operations`                         |
| `AI_PROVIDER_SHARED_MAX_CONCURRENCY`    | `2`      | Combined concurrency cap shared across Financial Insights & Operations Agent |

### Deployment Metadata and Worker Network Topology

- **Non-fabricated build metadata (`APP_BUILD_COMMIT`, `APP_DEPLOYED_AT`)**: `apps/api/Dockerfile` and `docker-compose.yml` accept optional `APP_BUILD_COMMIT` and `APP_DEPLOYED_AT` build/runtime variables. When omitted in local development, `get_deployment_info` reports `"unknown"` with `availability: "partial"` rather than fabricating commit SHAs or deployment timestamps. CI/CD pipelines should inject immutable build metadata explicitly (`--build-arg APP_BUILD_COMMIT="$(git rev-parse --short=12 HEAD)"` and `APP_DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"`).
- **Local-development Worker network tradeoff**: In `docker-compose.yml`, `flowledger_internal` uses `internal: true` (blocking host-gateway routing), while native macOS Metal GPU Ollama binds strictly to host loopback (`127.0.0.1:11434`). Attaching `worker` to `[edge, internal]` (with zero published `ports:` and `cap_drop: [ALL]`) allows `worker` to reach `http://host.docker.internal:11434` while `postgres`, `redis`, and `anvil` remain strictly internal-only. The local-development tradeoff is that `worker` shares outbound gateway reachability on the `edge` bridge.
- **Least-privilege production egress architecture**: Production deployments should place workers on a private internal subnet with zero public ingress and deny-by-default outbound firewall/NetworkPolicy rules (blocking arbitrary internet egress and cloud metadata `169.254.169.254`), routing self-hosted model inference over a dedicated private inference network (`inference_internal`) and restricting any required external HTTPS provider traffic (`443`) to an allowlisted egress proxy or dedicated egress-scoped worker pool.

### Persistence Bounds and Retention Policy

- **Queued cap per operator**: Maximum `3` concurrent `queued` investigations per operator (`HTTP 429` above limit).
- **Evidence persistence bound**: Maximum `24` evidence items and `131,072` bytes serialized JSON per investigation.
- **Execution trace bound**: Maximum `120` trace steps and `65,536` bytes serialized JSON per investigation; any capped trace appends an explicit `trace_truncated` lifecycle step and sets `traceTruncated: true` on detail responses.
- **Pagination bound**: Investigation listing enforces `limit` between `1` and `50` (default `20`).
- **Retention policy**: Investigations record an `expires_at` timestamp (default `7` days after creation). Automatic destructive purging of historical investigation, evidence, trace, and audit-event records is **not** enabled by default so incident records and development data are never deleted unexpectedly. Production deployments requiring automated retention should schedule an explicit, reviewed PostgreSQL archival/purge job filtering `completed_at < now() - interval '<retention_days> days'` (or `expires_at < now()`), while preserving audit events per compliance requirements.

## Multi-Worker Ownership, Queue Recovery, and Cancellation Guarantees

- **Dedicated queue & connection**: Investigations execute on `flowledger-operations` with a dedicated Redis connection so AI workloads cannot starve `flowledger-jobs` payment reconciliation.
- **Shared AI provider concurrency**: When Financial Insights and Operations Agent share an LLM backend (`ollama` or `openai_compatible`), both enforce their feature-level limit AND the shared provider Redis sorted-set lease (`flowledger:ai:provider:concurrency:<provider>`, default cap `AI_PROVIDER_SHARED_MAX_CONCURRENCY=2`), fail-closed on Redis outage, with periodic owner-safe lease renewal (`lease.renew()`).
- **Multi-worker lease ownership (no unconditional startup clobber)**: Each running investigation is claimed atomically (`queued -> running`) with a unique `worker_claim_token`. The active worker periodically renews `updated_at` (every `leaseMs / 4`) and its Redis concurrency lease. Another worker starting up or running periodic reconciliation (every `15s`) ONLY marks `running` rows whose lease expired (`updated_at <= now() - OPERATIONS_AGENT_OWNERSHIP_LEASE_MS`) as `failed` (`worker_interrupted`), giving a bounded recovery time of `<= 45s` (`leaseMs + 15s` sweep interval) without ever interrupting a healthy peer worker. Stale claim tokens cannot overwrite newer or terminal states. Checkpoint resumability is NOT claimed and expensive LLM runs are NOT automatically retried (`attempts: 1`).
- **Queue enqueue failure & queue-state loss**: If BullMQ enqueue fails during `POST /investigations`, the API atomically transitions the PostgreSQL row from `queued` to `failed` (`provider_unavailable`, `queue_enqueue_failed`, `authoritative_provider = NULL`) and returns `503` so rows are never stranded indefinitely. If Redis queue state is lost or the API crashes after PostgreSQL insert before enqueue, periodic worker reconciliation (`reconcileOperationsQueue`) rediscovers `queued` rows older than `10s` absent from BullMQ using deterministic `jobId: ops_inv_<id>` (idempotent, zero duplicate execution) and expires unrecoverable queued rows after `5` minutes (`failed`, `provider_unavailable`, `queued_investigation_expired`).
- **Cancellation & terminal-state races**: Cancellation propagates to active provider HTTP requests and tools via `AbortSignal` (polling DB cancellation every `500ms`, giving bounded cancellation latency `<= 500ms + HTTP abort teardown` for abortable requests; synchronous non-interruptible DB queries finish their short query timeout and discard results). Conditional persistence (`WHERE status = 'running' AND worker_claim_token = $token AND cancel_requested_at IS NULL`) ensures a cancelled investigation can never be overwritten as `completed` by a late provider response.

## Measured Local Model Tool-Calling Evaluation

Evaluated locally via Ollama (`0.40.19`) using `qwen2.5:7b` under live default execution budgets (`maxIterations=6`, `maxToolCalls=8`, `maxParallelTools=2`, `timeoutMs=120000`, `providerTimeoutMs=45000`, `maxContextBytes=48000`, `maxToolOutputBytes=12288`, `num_ctx=4096`, `temperature=0`, `repeat_penalty=1.05`):

- **Reproducible 9-scenario benchmark (`pnpm --filter @flowledger/api eval:operations:local`)**: Exercises `qwen2.5:7b` across healthy, degraded worker/backlog, unknown worker heartbeat, historical AI error during worker degradation, partial host/commit coverage limits, unavailable blockchain RPC provider, mixed-intent diagnostics + mutation, indirect prompt injection in logs, and multi-category compound prohibited requests.
- **Independent holdout suite (`pnpm --filter @flowledger/api eval:operations:local -- --suite=holdout`)**: Evaluates novel prompts and unseen evidence combinations (post-peak readiness, PostgreSQL outage + failed jobs, Stripe + pending fee-sync mixed subsystem degradation, host I/O & replication insufficiency, Redis outage + JSON log-override injection, mixed-intent fee audit + SQL/secret exfiltration, and novel compound prohibited phrasing) without tuning against holdout results.
- **Separate LLM vs. fallback measurement**: Tracks tool selection relevance, first-pass and final schema adherence, grounded LLM acceptance rate, correction-assisted recovery, deterministic fallback frequency, unsupported claim counts, LLM recommendation relevance, symptom accuracy, and median/max wall-clock latency without counting deterministic fallbacks as LLM report successes.
- **Scope note**: Results on these bounded fixture suites validate the evidence-constrained synthesis and validation pipeline on those scenarios and do **not** establish general model accuracy across arbitrary operational incidents.

## Known Limitations

- Application-level probes cannot observe host CPU, memory, disk utilization, PostgreSQL replication lag, expected orchestrator worker replica counts, or centralized container stdout log history; those signals are explicitly marked `unknown` or `partial`.
- OpenAI-compatible cloud providers are verified via deterministic protocol tests against controlled local HTTP mock servers rather than live paid cloud API calls.
- Automatic destructive retention cleanup is intentionally omitted; `expires_at` is persisted for future reviewed archival/purge jobs.
- Live multi-step tool calling quality depends on the selected local model; models without reliable native tool calling degrade safely to deterministic rules reports (`completed_with_fallback`).
