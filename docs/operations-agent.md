# FlowLedger AI Operations Agent

## Overview

The FlowLedger Operations Agent is a bounded, read-only operational investigation subsystem distinct from the merchant-facing Financial Insights assistant. It enables explicitly authorized **platform operators** to investigate runtime health, BullMQ queue backlogs, platform-wide payment operational aggregates, sanitized recent errors, PostgreSQL connectivity, provider availability, deployment metadata, and human-operated operational runbooks.

## Architectural Boundaries

The module lives under `apps/api/src/modules/operations-agent/` and preserves the modular-monolith boundary without introducing microservices, vector databases, RAG pipelines, or multi-agent orchestration:

1. **API and authorization** (`routes.ts`, `rate-limit.ts`): Express endpoints under `/api/v1/operations/*`, protected by server-side sessions, CSRF protection, trusted-origin enforcement, HMAC-keyed Redis rate limiting, and database-backed platform operator verification.
2. **Investigation lifecycle and persistence** (`repository.ts`, `schema.ts`): Explicit states (`queued`, `running`, `completed`, `completed_with_fallback`, `inconclusive`, `failed`, `cancelled`, `timed_out`) persisted in PostgreSQL with conditional atomic claiming (`queued -> running`), per-execution claim-token ownership leases, and audit event logging (`operations_investigation_events`).
3. **Bounded agent execution loop** (`executor.ts`): Iterative loop enforcing maximum iterations, total tool calls, parallel tool calls, deadline timeout, accumulated context size, tool output size, duplicate tool-call loop protection, continuous mid-execution operator authorization revalidation, and `AbortSignal` cancellation.
4. **Provider boundary** (`providers/deterministic-provider.ts`, `providers/ollama-provider.ts`, `providers/openai-provider.ts`, `providers/factory.ts`): Supports default credential-free deterministic runbook-driven investigation (`rules`), optional local Ollama native `/api/chat` tool calling (`ollama`), and optional OpenAI-compatible `/chat/completions` tool calling (`openai_compatible`).
5. **Allowlisted tool registry** (`tools/registry.ts`, `tools/collectors.ts`): Strictly allowlisted, Zod-validated read-only diagnostic tools with per-tool timeouts, output byte caps, secret redaction, and server-assigned evidence identifiers (`ev_<tool>_<seq>`).
6. **Operational claim grounding and report validation** (`claims.ts`, `report-validator.ts`): Closed 22-claim operational registry with deterministic per-claim evidence binding verified against collected `OperationalEvidence`, preventing fabricated metrics, unrelated evidence citations, cross-investigation evidence references, stale-as-current or partial-as-complete overclaims, contradictory observations masked as healthy, invented confidence percentages, ungrounded causal conclusions, and unsupported assertions in narrative text.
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

Cloud mode (`OPERATIONS_AGENT_PROVIDER=openai_compatible`) requires explicit configuration (`OPERATIONS_AGENT_OPENAI_BASE_URL`, `OPERATIONS_AGENT_OPENAI_API_KEY`, `OPERATIONS_AGENT_MODEL`).

- All tool outputs and error strings pass through strict sanitization (`sanitizeOperationalValue`) before persistence or transmission, stripping Bearer/Authorization headers, Stripe/webhook/simulator secrets, database/Redis connection strings, 64-hex private keys, checkout tokens, and customer email addresses.
- **Privacy disclosure**: Operational diagnostics (queue depths, aggregate payment status counts, provider latency/status, sanitized error codes, deployment version/environment) may themselves be operationally sensitive even after secret and PII redaction. Only enable `openai_compatible` when sending sanitized platform operational telemetry to the configured external endpoint is explicitly permitted by your security policy.

## Execution Budgets, Concurrency, and Persistence Bounds

| Setting                                 | Default  | Description                                                                  |
| --------------------------------------- | -------- | ---------------------------------------------------------------------------- |
| `OPERATIONS_AGENT_PROVIDER`             | `rules`  | Execution mode (`rules`, `ollama`, `openai_compatible`)                      |
| `OPERATIONS_AGENT_MAX_ITERATIONS`       | `6`      | Maximum agent reasoning/tool-calling turns                                   |
| `OPERATIONS_AGENT_MAX_TOOL_CALLS`       | `8`      | Maximum executed tools per investigation                                     |
| `OPERATIONS_AGENT_MAX_PARALLEL_TOOLS`   | `2`      | Maximum tools executed per model turn                                        |
| `OPERATIONS_AGENT_TIMEOUT_MS`           | `120000` | End-to-end investigation deadline (ms)                                       |
| `OPERATIONS_AGENT_PROVIDER_TIMEOUT_MS`  | `45000`  | Per-turn provider request timeout (ms)                                       |
| `OPERATIONS_AGENT_OWNERSHIP_LEASE_MS`   | `30000`  | Worker DB execution-ownership lease lifetime before stale recovery (ms)      |
| `OPERATIONS_AGENT_MAX_QUESTION_LENGTH`  | `1000`   | Maximum operator prompt length (chars)                                       |
| `OPERATIONS_AGENT_OPERATOR_CONCURRENCY` | `1`      | Concurrent investigations per operator                                       |
| `OPERATIONS_AGENT_GLOBAL_CONCURRENCY`   | `2`      | Global concurrent investigations across replicas                             |
| `OPERATIONS_AGENT_WORKER_CONCURRENCY`   | `1`      | BullMQ worker concurrency on `flowledger-operations`                         |
| `AI_PROVIDER_SHARED_MAX_CONCURRENCY`    | `2`      | Combined concurrency cap shared across Financial Insights & Operations Agent |

### Persistence Bounds and Retention Policy

- **Queued cap per operator**: Maximum `3` concurrent `queued` investigations per operator (`HTTP 429` above limit).
- **Evidence persistence bound**: Maximum `24` evidence items and `131,072` bytes serialized JSON per investigation.
- **Execution trace bound**: Maximum `120` trace steps and `65,536` bytes serialized JSON per investigation.
- **Pagination bound**: Investigation listing enforces `limit` between `1` and `50` (default `20`).
- **Retention policy**: Investigations record an `expires_at` timestamp (default `7` days after creation). Automatic destructive purging of historical investigation, evidence, trace, and audit-event records is **not** enabled by default so incident records and development data are never deleted unexpectedly. Production deployments requiring automated retention should schedule an explicit, reviewed PostgreSQL archival/purge job filtering `completed_at < now() - interval '<retention_days> days'` (or `expires_at < now()`), while preserving audit events per compliance requirements.

## Multi-Worker Ownership, Queue Recovery, and Cancellation Guarantees

- **Dedicated queue & connection**: Investigations execute on `flowledger-operations` with a dedicated Redis connection so AI workloads cannot starve `flowledger-jobs` payment reconciliation.
- **Shared AI provider concurrency**: When Financial Insights and Operations Agent share an LLM backend (`ollama` or `openai_compatible`), both enforce their feature-level limit AND the shared provider Redis sorted-set lease (`flowledger:ai:provider:concurrency:<provider>`, default cap `AI_PROVIDER_SHARED_MAX_CONCURRENCY=2`), fail-closed on Redis outage, with periodic owner-safe lease renewal (`lease.renew()`).
- **Multi-worker lease ownership (no unconditional startup clobber)**: Each running investigation is claimed atomically (`queued -> running`) with a unique `worker_claim_token`. The active worker periodically renews `updated_at` (every `leaseMs / 4`) and its Redis concurrency lease. Another worker starting up or running periodic reconciliation (every `15s`) ONLY marks `running` rows whose lease expired (`updated_at <= now() - OPERATIONS_AGENT_OWNERSHIP_LEASE_MS`) as `failed` (`worker_interrupted`), giving a bounded recovery time of `<= 45s` (`leaseMs + 15s` sweep interval) without ever interrupting a healthy peer worker. Stale claim tokens cannot overwrite newer or terminal states. Checkpoint resumability is NOT claimed and expensive LLM runs are NOT automatically retried (`attempts: 1`).
- **Queue enqueue failure & queue-state loss**: If BullMQ enqueue fails during `POST /investigations`, the API atomically transitions the PostgreSQL row from `queued` to `failed` (`provider_unavailable`, `queue_enqueue_failed`) and returns `503` so rows are never stranded indefinitely. If Redis queue state is lost or the API crashes after PostgreSQL insert before enqueue, periodic worker reconciliation (`reconcileOperationsQueue`) rediscovers `queued` rows older than `15s` absent from BullMQ using deterministic `jobId: ops_inv_<id>` (idempotent, zero duplicate execution) and expires unrecoverable queued rows after `10` minutes (`timed_out`).
- **Cancellation & terminal-state races**: Cancellation propagates to active provider HTTP requests and tools via `AbortSignal` (polling DB cancellation every `500ms`, giving bounded cancellation latency `<= 500ms + HTTP abort teardown` for abortable requests; synchronous non-interruptible DB queries finish their short query timeout and discard results). Conditional persistence (`WHERE status = 'running' AND worker_claim_token = $token AND cancel_requested_at IS NULL`) ensures a cancelled investigation can never be overwritten as `completed` by a late provider response.

## Measured Local Model Tool-Calling Evaluation

Evaluated locally on Apple M1 Pro (16 GiB RAM, Metal GPU) via loopback Ollama (`http://127.0.0.1:11434`) using `qwen2.5:7b` (`num_ctx=4096`, `num_predict=900`, `temperature=0`, `pnpm --filter @flowledger/api eval:operations:local`):

- **Fixture-backed local LLM evaluation**: Exercises actual `qwen2.5:7b` multi-step tool calling against deterministic diagnostic fixtures (reconciliation backlog, blockchain RPC failure, indirect prompt injection).
- **Live infrastructure investigation**: Verified through the running API + PostgreSQL + Redis + BullMQ worker stack against live database/queue/health probes.
- Three passing scenarios validate the grounded tool-calling pipeline on those cases and do **not** establish universal agent accuracy across arbitrary operational incidents.

## Known Limitations

- Application-level probes cannot observe host CPU, memory, disk utilization, PostgreSQL replication lag, expected orchestrator worker replica counts, or centralized container stdout log history; those signals are explicitly marked `unknown` or `partial`.
- OpenAI-compatible cloud providers are verified via deterministic protocol tests against controlled local HTTP mock servers rather than live paid cloud API calls.
- Automatic destructive retention cleanup is intentionally omitted; `expires_at` is persisted for future reviewed archival/purge jobs.
- Live multi-step tool calling quality depends on the selected local model; models without reliable native tool calling degrade safely to deterministic rules reports (`completed_with_fallback`).
