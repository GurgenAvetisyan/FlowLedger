import { operationalRunbookIdSchema, type OperationalRunbookId } from "@flowledger/shared";
import { Queue } from "bullmq";
import { and, count, eq, gte, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { AppConfig } from "../../../config.js";
import type { Database } from "../../../db/client.js";
import {
  cryptoTransferEvidence,
  financialInsightSnapshots,
  paymentProviderSessions,
  payments,
  webhookEvents,
} from "../../../db/schema.js";
import { FLOWLEDGER_INSIGHTS_QUEUE_NAME } from "../../insights/jobs.js";
import { FLOWLEDGER_QUEUE_NAME, FLOWLEDGER_QUEUE_PREFIX } from "../../jobs/constants.js";
import {
  DEFAULT_WORKER_HEALTH_MAX_AGE_MS,
  isRemoteWorkerHeartbeatFresh,
  isWorkerHealthFresh,
  readAllWorkerHeartbeatsFromRedis,
  readWorkerHealth,
} from "../../jobs/health.js";
import { getOperationalRunbook, listOperationalRunbookIds } from "../runbooks.js";
import { sanitizeOperationalText } from "../sanitize.js";
import { OperationsToolRegistry } from "./registry.js";

export const FLOWLEDGER_OPERATIONS_QUEUE_NAME = "flowledger-operations";

export interface SanitizedErrorRecord {
  category: string;
  code: string;
  service: string;
  message: string;
  observedAt: string;
}

export class RecentErrorRing {
  private readonly entries: SanitizedErrorRecord[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  record(entry: Omit<SanitizedErrorRecord, "observedAt"> & { observedAt?: string }): void {
    this.entries.push({
      category: sanitizeOperationalText(entry.category, 60),
      code: sanitizeOperationalText(entry.code, 60),
      service: sanitizeOperationalText(entry.service, 40),
      message: sanitizeOperationalText(entry.message, 220),
      observedAt: entry.observedAt ?? new Date().toISOString(),
    });
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
  }

  listSince(sinceMs: number): SanitizedErrorRecord[] {
    return this.entries.filter((entry) => Date.parse(entry.observedAt) >= sinceMs);
  }
}

export interface OperationsCollectorDependencies {
  config: AppConfig;
  database: Database;
  redis: Pick<Redis, "ping" | "get"> & Partial<Pick<Redis, "hgetall">>;
  queueConnection: Redis;
  recentErrorRing?: RecentErrorRing;
  appVersion: string;
  processStartedAt: Date;
  workerHealthMaxAgeMs?: number;
  fetchImpl?: typeof fetch;
}

const emptyInputSchema = z.object({}).strict();

const queueNameFilterSchema = z.enum(["all", "payments", "insights", "operations"]);

const queueMetricsInputSchema = z
  .object({
    queue: queueNameFilterSchema.default("all"),
  })
  .strict();

const timeWindowSchema = z.enum(["1h", "24h", "7d", "30d"]);

const paymentMetricsInputSchema = z
  .object({
    window: timeWindowSchema.default("24h"),
  })
  .strict();

const recentErrorsInputSchema = z
  .object({
    window: z.enum(["1h", "24h", "7d"]).default("24h"),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .strict();

const providerFilterSchema = z.enum([
  "all",
  "local_simulator",
  "stripe_test",
  "local_crypto",
  "ollama",
  "openai_compatible",
]);

const providerStatusInputSchema = z
  .object({
    provider: providerFilterSchema.default("all"),
  })
  .strict();

const runbookInputSchema = z
  .object({
    runbookId: operationalRunbookIdSchema,
  })
  .strict();

function windowToMs(window: "1h" | "24h" | "7d" | "30d"): number {
  switch (window) {
    case "1h":
      return 60 * 60 * 1_000;
    case "24h":
      return 24 * 60 * 60 * 1_000;
    case "7d":
      return 7 * 24 * 60 * 60 * 1_000;
    case "30d":
      return 30 * 24 * 60 * 60 * 1_000;
  }
}

async function boundedProbe<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<
  { ok: true; value: T; latencyMs: number } | { ok: false; latencyMs: number; reason: string }
> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        const onAbort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          reject(new Error("timeout"));
        }, timeoutMs);
      }),
    ]);
    return { ok: true, value, latencyMs: Date.now() - started };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      reason: error instanceof Error ? error.message : "probe_failed",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createOperationsToolRegistry(
  deps: OperationsCollectorDependencies,
): OperationsToolRegistry {
  const registry = new OperationsToolRegistry();
  const fetchFn = deps.fetchImpl ?? fetch;
  const workerMaxAgeMs = deps.workerHealthMaxAgeMs ?? DEFAULT_WORKER_HEALTH_MAX_AGE_MS;

  // 1. get_service_health
  registry.register({
    name: "get_service_health",
    description:
      "Inspect trusted runtime health for the API, PostgreSQL, Redis, and background worker heartbeat freshness.",
    inputSchema: emptyInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 5_000,
    maxOutputBytes: 8_192,
    evidenceClassification: "service_health",
    execute: async (_input, context) => {
      const [pgProbe, redisProbe] = await Promise.all([
        boundedProbe(() => deps.database.check(), 2_500, context.signal),
        boundedProbe(
          async () => {
            const pong = await deps.redis.ping();
            if (pong !== "PONG") throw new Error("unexpected_ping");
            return pong;
          },
          2_000,
          context.signal,
        ),
      ]);

      const postgresState = pgProbe.ok ? "healthy" : "unavailable";
      const redisState = redisProbe.ok ? "healthy" : "unavailable";

      let workerState: "healthy" | "degraded" | "unavailable" | "unknown" = "unknown";
      let workerSource = "unobservable";
      let workerHeartbeatAgeSeconds: number | null = null;
      let workerReportedStatus: string | null = null;
      let workerLastSweepAt: string | null = null;
      let observedWorkers = 0;
      let healthyWorkers = 0;
      let staleWorkers = 0;
      let stoppedWorkers = 0;
      const limitations: string[] = [
        "Container orchestration metrics (host CPU, memory, and Docker daemon status) are not observable from the API process.",
      ];

      if (redisProbe.ok) {
        const snapshots = await readAllWorkerHeartbeatsFromRedis(deps.redis);
        if (snapshots.length > 0) {
          workerSource = "redis_worker_heartbeat";
          observedWorkers = snapshots.length;
          let freshestAgeMs: number | null = null;
          let stalestAgeMs: number | null = null;
          for (const snap of snapshots) {
            const freshness = isRemoteWorkerHeartbeatFresh(snap, Date.now(), workerMaxAgeMs);
            if (freshness.ageMs !== null) {
              if (freshestAgeMs === null || freshness.ageMs < freshestAgeMs) {
                freshestAgeMs = freshness.ageMs;
              }
              if (stalestAgeMs === null || freshness.ageMs > stalestAgeMs) {
                stalestAgeMs = freshness.ageMs;
              }
            }
            if (snap.lastSuccessfulSweepAt) {
              if (!workerLastSweepAt || snap.lastSuccessfulSweepAt > workerLastSweepAt) {
                workerLastSweepAt = snap.lastSuccessfulSweepAt;
              }
            }
            if (snap.status === "stopped") {
              stoppedWorkers += 1;
            } else if (freshness.fresh) {
              healthyWorkers += 1;
            } else {
              staleWorkers += 1;
            }
          }
          if (healthyWorkers > 0 && staleWorkers === 0 && stoppedWorkers === 0) {
            workerState = "healthy";
            workerReportedStatus = "ready";
            workerHeartbeatAgeSeconds =
              freshestAgeMs !== null ? Math.round(freshestAgeMs / 1_000) : null;
            limitations.push(
              `Observed ${healthyWorkers} healthy worker instance(s); expected replica count is not statically observable without container orchestrator metadata.`,
            );
          } else if (healthyWorkers > 0) {
            // One healthy worker does not mask another stale or stopped worker instance.
            workerState = "degraded";
            workerReportedStatus = "partial_degraded";
            workerHeartbeatAgeSeconds =
              stalestAgeMs !== null ? Math.round(stalestAgeMs / 1_000) : null;
            limitations.push(
              `Mixed worker fleet health observed: ${healthyWorkers} healthy, ${staleWorkers} stale, ${stoppedWorkers} stopped out of ${observedWorkers} observed instance(s).`,
            );
          } else if (stoppedWorkers === observedWorkers) {
            workerState = "unavailable";
            workerReportedStatus = "stopped";
            workerHeartbeatAgeSeconds =
              stalestAgeMs !== null ? Math.round(stalestAgeMs / 1_000) : null;
          } else {
            workerState = "degraded";
            workerReportedStatus = "stale";
            workerHeartbeatAgeSeconds =
              stalestAgeMs !== null ? Math.round(stalestAgeMs / 1_000) : null;
          }
        }
      }

      if (workerState === "unknown") {
        const localSnapshot = await readWorkerHealth();
        if (localSnapshot) {
          workerSource = "local_health_file";
          observedWorkers = 1;
          workerReportedStatus = localSnapshot.status;
          workerLastSweepAt = localSnapshot.lastSuccessfulSweepAt;
          const updatedAt = Date.parse(localSnapshot.updatedAt);
          workerHeartbeatAgeSeconds = Number.isFinite(updatedAt)
            ? Math.max(0, Math.round((Date.now() - updatedAt) / 1_000))
            : null;
          if (localSnapshot.status === "stopped") {
            workerState = "unavailable";
            stoppedWorkers = 1;
          } else if (isWorkerHealthFresh(localSnapshot, Date.now(), workerMaxAgeMs)) {
            workerState = "healthy";
            healthyWorkers = 1;
          } else {
            workerState = "degraded";
            staleWorkers = 1;
          }
        } else {
          limitations.push(
            "Background worker heartbeat was not found in Redis or local process health file; worker health is reported as unknown rather than assumed healthy.",
          );
        }
      }

      const apiState = pgProbe.ok && redisProbe.ok ? "healthy" : "degraded";
      const availability =
        workerState === "unknown"
          ? "partial"
          : pgProbe.ok || redisProbe.ok
            ? "available"
            : "unavailable";

      return {
        scope: "platform:services",
        availability,
        source: "Runtime readiness probes (PostgreSQL SELECT 1, Redis PING, worker heartbeat)",
        freshness: "live_probe",
        limitations,
        summary: `API=${apiState}, PostgreSQL=${postgresState} (${pgProbe.latencyMs}ms), Redis=${redisState} (${redisProbe.latencyMs}ms), Worker=${workerState}${workerHeartbeatAgeSeconds !== null ? ` (heartbeat ${workerHeartbeatAgeSeconds}s ago, observed=${observedWorkers}, healthy=${healthyWorkers})` : ""}.`,
        data: {
          api: apiState,
          postgres: postgresState,
          postgresLatencyMs: pgProbe.latencyMs,
          redis: redisState,
          redisLatencyMs: redisProbe.latencyMs,
          worker: {
            status: workerState,
            reportedStatus: workerReportedStatus,
            heartbeatAgeSeconds: workerHeartbeatAgeSeconds,
            freshnessThresholdSeconds: Math.round(workerMaxAgeMs / 1_000),
            lastSuccessfulSweepAt: workerLastSweepAt,
            observationSource: workerSource,
            observedWorkers,
            healthyWorkers,
            staleWorkers,
            stoppedWorkers,
          },
          observedAt: new Date().toISOString(),
        },
      };
    },
  });

  // 2. get_queue_metrics
  registry.register({
    name: "get_queue_metrics",
    description:
      "Inspect read-only BullMQ job counts, oldest eligible waiting job age, and scheduler availability for configured queues.",
    inputSchema: queueMetricsInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {
        queue: {
          type: "string",
          enum: ["all", "payments", "insights", "operations"],
          description: "Target queue scope (default: all).",
        },
      },
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 5_000,
    maxOutputBytes: 12_288,
    evidenceClassification: "queue_metrics",
    execute: async (input, context) => {
      const targets: Array<{ key: string; name: string }> = [];
      if (input.queue === "all" || input.queue === "payments") {
        targets.push({ key: "payments", name: FLOWLEDGER_QUEUE_NAME });
      }
      if (input.queue === "all" || input.queue === "insights") {
        targets.push({ key: "insights", name: FLOWLEDGER_INSIGHTS_QUEUE_NAME });
      }
      if (input.queue === "all" || input.queue === "operations") {
        targets.push({ key: "operations", name: FLOWLEDGER_OPERATIONS_QUEUE_NAME });
      }

      const queuesResult: Record<string, unknown> = {};
      let anySucceeded = false;
      let anyFailed = false;
      let totalWaiting = 0;
      let totalFailed = 0;

      for (const target of targets) {
        const q = new Queue(target.name, {
          connection: deps.queueConnection,
          prefix: FLOWLEDGER_QUEUE_PREFIX,
        });
        try {
          const probe = await boundedProbe(
            async () => {
              const counts = await q.getJobCounts(
                "waiting",
                "active",
                "delayed",
                "failed",
                "completed",
              );
              const waitingJobs = await q.getWaiting(0, 0);
              const oldestWaitingTs = waitingJobs[0]?.timestamp ?? null;
              const oldestWaitingAgeSeconds =
                typeof oldestWaitingTs === "number"
                  ? Math.max(0, Math.round((Date.now() - oldestWaitingTs) / 1_000))
                  : null;
              const schedulers = await q.getJobSchedulers(0, 20).catch(() => null);
              return {
                counts,
                oldestWaitingAgeSeconds,
                schedulerCount: Array.isArray(schedulers) ? schedulers.length : null,
              };
            },
            3_000,
            context.signal,
          );

          if (probe.ok) {
            anySucceeded = true;
            const waiting = probe.value.counts.waiting ?? 0;
            const active = probe.value.counts.active ?? 0;
            const delayed = probe.value.counts.delayed ?? 0;
            const failed = probe.value.counts.failed ?? 0;
            const completed = probe.value.counts.completed ?? 0;
            totalWaiting += waiting;
            totalFailed += failed;
            queuesResult[target.key] = {
              queueName: target.name,
              waiting,
              active,
              delayed,
              failed,
              completed,
              oldestWaitingAgeSeconds: probe.value.oldestWaitingAgeSeconds,
              schedulerCount: probe.value.schedulerCount,
              backlogIndicator:
                waiting >= 10 || (probe.value.oldestWaitingAgeSeconds ?? 0) >= 120
                  ? "elevated"
                  : "normal",
            };
          } else {
            anyFailed = true;
            queuesResult[target.key] = {
              queueName: target.name,
              availability: "unavailable",
              reason: "queue_inspection_unavailable",
            };
          }
        } finally {
          await q.close().catch(() => undefined);
        }
      }

      const availability = anySucceeded ? (anyFailed ? "partial" : "available") : "unavailable";

      return {
        scope: `platform:queues:${input.queue}`,
        availability,
        source: "BullMQ read-only queue metadata (configured queues only)",
        freshness: "live_probe",
        limitations: [
          "Raw job payloads are intentionally omitted to prevent secret or customer data disclosure.",
          "Observed queue backlog indicates queued work volume, not a confirmed root cause by itself.",
        ],
        summary: anySucceeded
          ? `Inspected ${targets.length} queue(s): total waiting=${totalWaiting}, total failed=${totalFailed}.`
          : "BullMQ queue metrics were unavailable because Redis could not be queried.",
        data: {
          queues: queuesResult,
          totalWaiting,
          totalFailed,
          observedAt: new Date().toISOString(),
        },
      };
    },
  });

  // 3. get_payment_metrics
  registry.register({
    name: "get_payment_metrics",
    description:
      "Retrieve platform-wide read-only payment operational aggregates (status counts, provider failures, reconciliation-required operations, pending fees, and crypto investigations) over a bounded window.",
    inputSchema: paymentMetricsInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {
        window: {
          type: "string",
          enum: ["1h", "24h", "7d", "30d"],
          description: "Bounded analysis window (default: 24h).",
        },
      },
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 5_000,
    maxOutputBytes: 12_288,
    evidenceClassification: "payment_metrics",
    execute: async (input, context) => {
      const since = new Date(Date.now() - windowToMs(input.window));
      const probe = await boundedProbe(
        async () => {
          const statusRows = await deps.database.db
            .select({
              status: payments.status,
              total: count(),
            })
            .from(payments)
            .where(gte(payments.createdAt, since))
            .groupBy(payments.status);

          const providerFailureRows = await deps.database.db
            .select({
              provider: payments.provider,
              total: count(),
            })
            .from(payments)
            .where(and(gte(payments.createdAt, since), eq(payments.status, "failed")))
            .groupBy(payments.provider);

          const [pendingFeeRow] = await deps.database.db
            .select({ total: count() })
            .from(payments)
            .where(and(eq(payments.status, "succeeded"), eq(payments.feeStatus, "pending")));

          const [reconcileRow] = await deps.database.db
            .select({
              total: count(),
              oldestCreatedAt: sql<string | null>`min(${paymentProviderSessions.createdAt})::text`,
            })
            .from(paymentProviderSessions)
            .where(
              inArray(paymentProviderSessions.status, [
                "creating",
                "indeterminate",
                "reconciliation_required",
              ]),
            );

          const [cryptoInvRow] = await deps.database.db
            .select({ total: count() })
            .from(cryptoTransferEvidence)
            .where(
              inArray(cryptoTransferEvidence.confirmationState, [
                "mismatched",
                "investigation_required",
              ]),
            );

          return {
            statusRows,
            providerFailureRows,
            pendingFeeSyncCount: Number(pendingFeeRow?.total ?? 0),
            reconciliationRequiredCount: Number(reconcileRow?.total ?? 0),
            oldestRecoverableCreatedAt: reconcileRow?.oldestCreatedAt ?? null,
            cryptoInvestigationRequiredCount: Number(cryptoInvRow?.total ?? 0),
          };
        },
        4_000,
        context.signal,
      );

      if (!probe.ok) {
        return {
          scope: `platform:payments:${input.window}`,
          availability: "unavailable",
          source: "PostgreSQL read-only operational payment aggregates",
          freshness: "unavailable",
          limitations: ["PostgreSQL payment aggregate query failed or timed out."],
          summary: "Payment operational metrics could not be queried from PostgreSQL.",
          data: {
            window: input.window,
            status: "unavailable",
          },
        };
      }

      const countsByStatus: Record<string, number> = {
        succeeded: 0,
        failed: 0,
        pending: 0,
        processing: 0,
        expired: 0,
      };
      for (const row of probe.value.statusRows) {
        countsByStatus[row.status] = Number(row.total);
      }

      const providerFailures: Record<string, number> = {};
      for (const row of probe.value.providerFailureRows) {
        providerFailures[row.provider] = Number(row.total);
      }

      const oldestAgeSeconds = probe.value.oldestRecoverableCreatedAt
        ? Math.max(
            0,
            Math.round((Date.now() - Date.parse(probe.value.oldestRecoverableCreatedAt)) / 1_000),
          )
        : null;

      return {
        scope: `platform:payments:${input.window}`,
        availability: "available",
        source: "PostgreSQL read-only platform payment operational aggregates",
        freshness: "live_query",
        limitations: [
          "Aggregates are intentionally platform-wide operational counts without customer PII or merchant-level breakdowns.",
        ],
        summary: `Window ${input.window}: succeeded=${countsByStatus.succeeded}, failed=${countsByStatus.failed}, pending=${countsByStatus.pending}, processing=${countsByStatus.processing}, reconciliationRequired=${probe.value.reconciliationRequiredCount}, pendingFeeSync=${probe.value.pendingFeeSyncCount}, cryptoInvestigations=${probe.value.cryptoInvestigationRequiredCount}.`,
        data: {
          window: input.window,
          succeededCount: countsByStatus.succeeded,
          failedCount: countsByStatus.failed,
          pendingCount: countsByStatus.pending,
          processingCount: countsByStatus.processing,
          expiredCount: countsByStatus.expired,
          providerFailures,
          reconciliationRequiredCount: probe.value.reconciliationRequiredCount,
          oldestRecoverableAgeSeconds: Number.isFinite(oldestAgeSeconds) ? oldestAgeSeconds : null,
          pendingFeeSyncCount: probe.value.pendingFeeSyncCount,
          cryptoInvestigationRequiredCount: probe.value.cryptoInvestigationRequiredCount,
          observedAt: new Date().toISOString(),
        },
      };
    },
  });

  // 4. get_recent_errors
  registry.register({
    name: "get_recent_errors",
    description:
      "Retrieve sanitized summaries of recent operational errors from BullMQ failed jobs, webhook processing failures, failed insight snapshots, crypto investigation flags, and bounded runtime error events.",
    inputSchema: recentErrorsInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {
        window: {
          type: "string",
          enum: ["1h", "24h", "7d"],
          description: "Bounded error lookback window (default: 24h).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum grouped error summaries to return (default: 10).",
        },
      },
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 5_000,
    maxOutputBytes: 12_288,
    evidenceClassification: "recent_errors",
    execute: async (input, context) => {
      const sinceMs = Date.now() - windowToMs(input.window);
      const sinceDate = new Date(sinceMs);

      interface GroupedError {
        category: string;
        code: string;
        service: string;
        count: number;
        firstObservedAt: string;
        lastObservedAt: string;
        representativeMessage: string;
      }

      const grouped = new Map<string, GroupedError>();
      const addEvent = (
        category: string,
        code: string,
        service: string,
        message: string,
        observedAt: string,
      ) => {
        const safeCategory = sanitizeOperationalText(category, 60);
        const safeCode = sanitizeOperationalText(code, 60);
        const safeService = sanitizeOperationalText(service, 40);
        const safeMessage = sanitizeOperationalText(message, 220);
        const key = `${safeService}:${safeCategory}:${safeCode}`;
        const existing = grouped.get(key);
        if (!existing) {
          grouped.set(key, {
            category: safeCategory,
            code: safeCode,
            service: safeService,
            count: 1,
            firstObservedAt: observedAt,
            lastObservedAt: observedAt,
            representativeMessage: safeMessage,
          });
        } else {
          existing.count += 1;
          if (observedAt < existing.firstObservedAt) existing.firstObservedAt = observedAt;
          if (observedAt > existing.lastObservedAt) {
            existing.lastObservedAt = observedAt;
            existing.representativeMessage = safeMessage;
          }
        }
      };

      const sourcesChecked: string[] = [];
      const sourcesUnavailable: string[] = [];

      // 1) In-process sanitized error ring
      if (deps.recentErrorRing) {
        sourcesChecked.push("api_runtime_ring");
        for (const item of deps.recentErrorRing.listSince(sinceMs)) {
          addEvent(item.category, item.code, item.service, item.message, item.observedAt);
        }
      }

      // 2) PostgreSQL operational error events (webhooks, failed insights, crypto investigations)
      const dbProbe = await boundedProbe(
        async () => {
          const failedWebhooks = await deps.database.db
            .select({
              provider: webhookEvents.provider,
              outcome: webhookEvents.outcome,
              eventType: webhookEvents.eventType,
              diagnosticCode: webhookEvents.diagnosticCode,
              receivedAt: webhookEvents.receivedAt,
            })
            .from(webhookEvents)
            .where(
              and(
                gte(webhookEvents.receivedAt, sinceDate),
                inArray(webhookEvents.outcome, ["quarantined", "retryable_failure"]),
              ),
            )
            .limit(40);

          const failedInsights = await deps.database.db
            .select({
              failureCode: financialInsightSnapshots.failureCode,
              providerMode: financialInsightSnapshots.providerMode,
              updatedAt: financialInsightSnapshots.updatedAt,
            })
            .from(financialInsightSnapshots)
            .where(
              and(
                gte(financialInsightSnapshots.updatedAt, sinceDate),
                eq(financialInsightSnapshots.status, "failed"),
              ),
            )
            .limit(40);

          const cryptoErrors = await deps.database.db
            .select({
              state: cryptoTransferEvidence.confirmationState,
              diagnosticCode: cryptoTransferEvidence.diagnosticCode,
              updatedAt: cryptoTransferEvidence.updatedAt,
            })
            .from(cryptoTransferEvidence)
            .where(
              and(
                gte(cryptoTransferEvidence.updatedAt, sinceDate),
                inArray(cryptoTransferEvidence.confirmationState, [
                  "mismatched",
                  "investigation_required",
                ]),
              ),
            )
            .limit(40);

          return { failedWebhooks, failedInsights, cryptoErrors };
        },
        3_000,
        context.signal,
      );

      if (dbProbe.ok) {
        sourcesChecked.push("postgresql_operational_events");
        for (const wh of dbProbe.value.failedWebhooks) {
          addEvent(
            "webhook_processing",
            wh.diagnosticCode ?? wh.outcome,
            `webhook:${wh.provider}`,
            `Webhook ${wh.eventType} ended with ${wh.outcome}.`,
            wh.receivedAt.toISOString(),
          );
        }
        for (const ins of dbProbe.value.failedInsights) {
          addEvent(
            "ai_insights",
            ins.failureCode ?? "insights_failed",
            `insights:${ins.providerMode}`,
            `Financial insight snapshot failed (${ins.failureCode ?? "unknown"}).`,
            ins.updatedAt.toISOString(),
          );
        }
        for (const ce of dbProbe.value.cryptoErrors) {
          addEvent(
            "crypto_reconciliation",
            ce.diagnosticCode ?? ce.state,
            "crypto",
            ce.diagnosticCode
              ? `Crypto transfer marked ${ce.state} (${ce.diagnosticCode}).`
              : `Crypto transfer marked ${ce.state}.`,
            ce.updatedAt.toISOString(),
          );
        }
      } else {
        sourcesUnavailable.push("postgresql_operational_events");
      }

      // 3) BullMQ failed jobs across configured queues
      const queueNames = [
        FLOWLEDGER_QUEUE_NAME,
        FLOWLEDGER_INSIGHTS_QUEUE_NAME,
        FLOWLEDGER_OPERATIONS_QUEUE_NAME,
      ];
      let queueSourceOk = false;
      for (const qName of queueNames) {
        const q = new Queue(qName, {
          connection: deps.queueConnection,
          prefix: FLOWLEDGER_QUEUE_PREFIX,
        });
        try {
          const qProbe = await boundedProbe(() => q.getFailed(0, 14), 2_000, context.signal);
          if (qProbe.ok) {
            queueSourceOk = true;
            for (const job of qProbe.value) {
              const ts = job.finishedOn ?? job.timestamp ?? Date.now();
              if (ts < sinceMs) continue;
              addEvent(
                "background_job",
                `job_failed:${job.name}`,
                qName,
                job.failedReason || "Background job failed",
                new Date(ts).toISOString(),
              );
            }
          }
        } finally {
          await q.close().catch(() => undefined);
        }
      }
      if (queueSourceOk) {
        sourcesChecked.push("bullmq_failed_jobs");
      } else {
        sourcesUnavailable.push("bullmq_failed_jobs");
      }

      const summaries = Array.from(grouped.values())
        .sort((a, b) => b.count - a.count || b.lastObservedAt.localeCompare(a.lastObservedAt))
        .slice(0, input.limit);
      const totalErrorsObserved = summaries.reduce((sum, item) => sum + item.count, 0);

      return {
        scope: `platform:errors:${input.window}`,
        availability: sourcesChecked.length > 0 ? "partial" : "unavailable",
        source:
          "Bounded sanitized operational error sources (PostgreSQL events, BullMQ failed jobs, runtime ring)",
        freshness: "live_query",
        limitations: [
          "Coverage is partial: centralized historical container stdout logs are not aggregated in this environment.",
          ...(sourcesUnavailable.length > 0
            ? [`Unavailable error sources: ${sourcesUnavailable.join(", ")}.`]
            : []),
        ],
        summary: `Observed ${totalErrorsObserved} sanitized error event(s) across ${summaries.length} category group(s) in the last ${input.window} (partial log coverage).`,
        data: {
          window: input.window,
          coverage: "partial",
          sourcesChecked,
          sourcesUnavailable,
          totalErrorsObserved,
          summaries,
          observedAt: new Date().toISOString(),
        },
      };
    },
  });

  // 5. get_database_health
  registry.register({
    name: "get_database_health",
    description:
      "Check PostgreSQL read-only connectivity probe latency and application pg.Pool connection statistics.",
    inputSchema: emptyInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 4_000,
    maxOutputBytes: 6_144,
    evidenceClassification: "database_health",
    execute: async (_input, context) => {
      const probe = await boundedProbe(() => deps.database.check(), 3_000, context.signal);
      const poolStats = {
        totalConnections: deps.database.pool.totalCount,
        idleConnections: deps.database.pool.idleCount,
        waitingRequests: deps.database.pool.waitingCount,
      };
      const status = probe.ok ? "healthy" : "unavailable";

      return {
        scope: "platform:database",
        availability: probe.ok ? "available" : "unavailable",
        source: "Predefined parameterized PostgreSQL SELECT 1 probe and pg.Pool runtime counters",
        freshness: "live_probe",
        limitations: [
          "Host CPU utilization, disk usage, replication lag, slow-query profiles, and backup health are unknown from application-level probes.",
        ],
        summary: probe.ok
          ? `PostgreSQL is healthy (probe ${probe.latencyMs}ms; pool total=${poolStats.totalConnections}, idle=${poolStats.idleConnections}, waiting=${poolStats.waitingRequests}).`
          : `PostgreSQL connectivity probe failed after ${probe.latencyMs}ms.`,
        data: {
          status,
          probeLatencyMs: probe.latencyMs,
          pool: poolStats,
          cpuUtilization: "unknown",
          diskUtilization: "unknown",
          replicationLag: "unknown",
          backupHealth: "unknown",
          observedAt: new Date().toISOString(),
        },
      };
    },
  });

  // 6. get_provider_status
  registry.register({
    name: "get_provider_status",
    description:
      "Inspect safe, non-mutating configuration and availability status for payment and optional AI providers.",
    inputSchema: providerStatusInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: [
            "all",
            "local_simulator",
            "stripe_test",
            "local_crypto",
            "ollama",
            "openai_compatible",
          ],
          description: "Specific provider or all (default: all).",
        },
      },
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 6_000,
    maxOutputBytes: 10_240,
    evidenceClassification: "provider_status",
    execute: async (input, context) => {
      const want = (name: string) => input.provider === "all" || input.provider === name;
      const providers: Record<string, Record<string, unknown>> = {};

      if (want("local_simulator")) {
        const enabled = deps.config.PAYMENT_PROVIDER === "simulator";
        providers.local_simulator = {
          configured: true,
          enabled,
          status: "available",
          mode: "local_in_process",
        };
      }

      if (want("stripe_test")) {
        const configured = Boolean(
          deps.config.STRIPE_SECRET_KEY && deps.config.STRIPE_WEBHOOK_SECRET,
        );
        const enabled = deps.config.PAYMENT_PROVIDER === "stripe";
        providers.stripe_test = {
          configured,
          enabled,
          status: !configured ? "not_configured" : "not_checked",
          note: configured
            ? "Stripe test-mode credentials are configured; no synthetic financial transaction is executed during status probes."
            : "Stripe test mode is not configured.",
        };
      }

      if (want("local_crypto")) {
        const configured = Boolean(
          deps.config.CRYPTO_RPC_URL &&
            deps.config.CRYPTO_TOKEN_ADDRESS &&
            deps.config.CRYPTO_CHAIN_INSTANCE_ID,
        );
        const enabled = deps.config.PAYMENT_PROVIDER === "crypto";
        if (!configured || !deps.config.CRYPTO_RPC_URL) {
          providers.local_crypto = {
            configured: false,
            enabled,
            status: "not_configured",
          };
        } else {
          const rpcUrl = deps.config.CRYPTO_RPC_URL;
          const probe = await boundedProbe(
            async () => {
              const res = await fetchFn(rpcUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "eth_blockNumber",
                  params: [],
                }),
                signal: context.signal,
              });
              if (!res.ok) throw new Error(`http_${res.status}`);
              const body = (await res.json()) as { result?: string };
              return body.result ? Number.parseInt(body.result, 16) : null;
            },
            2_500,
            context.signal,
          );
          providers.local_crypto = {
            configured: true,
            enabled,
            status: probe.ok ? "available" : "unavailable",
            latencyMs: probe.latencyMs,
            blockNumber: probe.ok ? probe.value : null,
            chainId: Number(deps.config.CRYPTO_CHAIN_ID),
          };
        }
      }

      if (want("ollama")) {
        const configured = Boolean(deps.config.OLLAMA_BASE_URL);
        const enabled =
          deps.config.INSIGHTS_PROVIDER === "ollama" ||
          deps.config.OPERATIONS_AGENT_PROVIDER === "ollama";
        if (!configured || !deps.config.OLLAMA_BASE_URL) {
          providers.ollama = {
            configured: false,
            enabled,
            status: "not_configured",
          };
        } else {
          const tagsUrl = `${deps.config.OLLAMA_BASE_URL.replace(/\/+$/, "")}/api/tags`;
          const probe = await boundedProbe(
            async () => {
              const res = await fetchFn(tagsUrl, { method: "GET", signal: context.signal });
              if (!res.ok) throw new Error(`http_${res.status}`);
              const body = (await res.json()) as { models?: Array<{ name?: string }> };
              return (body.models ?? [])
                .map((m) => m.name)
                .filter((name): name is string => typeof name === "string")
                .slice(0, 10);
            },
            2_500,
            context.signal,
          );
          const expectedModel =
            deps.config.OPERATIONS_AGENT_MODEL ?? deps.config.OLLAMA_MODEL ?? null;
          const modelInstalled =
            probe.ok && expectedModel
              ? probe.value.some(
                  (name) => name === expectedModel || name.startsWith(`${expectedModel}:`),
                )
              : null;
          providers.ollama = {
            configured: true,
            enabled,
            status: !probe.ok ? "unavailable" : modelInstalled === false ? "degraded" : "available",
            latencyMs: probe.latencyMs,
            configuredModel: expectedModel,
            modelInstalled,
          };
        }
      }

      if (want("openai_compatible")) {
        const configured = Boolean(
          deps.config.OPENAI_COMPATIBLE_BASE_URL && deps.config.OPENAI_COMPATIBLE_API_KEY,
        );
        const enabled =
          deps.config.INSIGHTS_PROVIDER === "openai_compatible" ||
          deps.config.OPERATIONS_AGENT_PROVIDER === "openai_compatible";
        providers.openai_compatible = {
          configured,
          enabled,
          status: configured ? "not_checked" : "not_configured",
          note: configured
            ? "Paid LLM inference is not invoked during passive provider status checks."
            : "OpenAI-compatible cloud provider is not configured.",
        };
      }

      const statusList = Object.entries(providers)
        .map(([k, v]) => {
          const status = String(v.status);
          if (status === "not_configured") return `${k}=not_configured`;
          const role = v.enabled === true ? "active" : "standby";
          return `${k}=${status} (${role})`;
        })
        .join(", ");

      return {
        scope: `platform:providers:${input.provider}`,
        availability: "available",
        source: "Server configuration and non-mutating provider probes",
        freshness: "live_probe",
        limitations: [
          "Provider probes never execute financial transactions, paid LLM completions, or state mutations.",
          "Unconfigured optional providers report not_configured and are not operational outages.",
        ],
        summary: `Provider status: ${statusList}.`,
        data: {
          activePaymentProvider: deps.config.PAYMENT_PROVIDER,
          activeInsightsProvider: deps.config.INSIGHTS_PROVIDER,
          activeOperationsAgentProvider: deps.config.OPERATIONS_AGENT_PROVIDER,
          providers,
          observedAt: new Date().toISOString(),
        },
      };
    },
  });

  // 7. get_deployment_info
  registry.register({
    name: "get_deployment_info",
    description:
      "Retrieve trusted server-owned application version, runtime mode, configured provider modes, and process uptime.",
    inputSchema: emptyInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 2_000,
    maxOutputBytes: 4_096,
    evidenceClassification: "deployment_info",
    execute: async () => {
      const uptimeSeconds = Math.max(
        0,
        Math.round((Date.now() - deps.processStartedAt.getTime()) / 1_000),
      );
      const commitSha = deps.config.APP_BUILD_COMMIT ?? "unknown";
      const deployedAt = deps.config.APP_DEPLOYED_AT ?? "unknown";
      const limitations: string[] = [];
      if (commitSha === "unknown") {
        limitations.push("Build commit SHA was not injected at build/runtime (APP_BUILD_COMMIT).");
      }
      if (deployedAt === "unknown") {
        limitations.push("Deployment timestamp was not injected at deploy time (APP_DEPLOYED_AT).");
      }

      return {
        scope: "platform:deployment",
        availability: commitSha === "unknown" || deployedAt === "unknown" ? "partial" : "available",
        source: "Trusted server configuration and process runtime metadata",
        freshness: "live_runtime",
        limitations,
        summary: `FlowLedger v${deps.appVersion} (${deps.config.NODE_ENV}, commit=${commitSha}, uptime=${uptimeSeconds}s, paymentProvider=${deps.config.PAYMENT_PROVIDER}, opsAgent=${deps.config.OPERATIONS_AGENT_PROVIDER}).`,
        data: {
          appVersion: deps.appVersion,
          commitSha,
          runtimeEnvironment: deps.config.NODE_ENV,
          deployedAt,
          processStartedAt: deps.processStartedAt.toISOString(),
          uptimeSeconds,
          providerModes: {
            payment: deps.config.PAYMENT_PROVIDER,
            insights: deps.config.INSIGHTS_PROVIDER,
            operationsAgent: deps.config.OPERATIONS_AGENT_PROVIDER,
          },
          observedAt: new Date().toISOString(),
        },
      };
    },
  });

  // 8. get_runbook
  registry.register({
    name: "get_runbook",
    description: `Fetch a versioned human-operated operational runbook from the allowlisted registry (${listOperationalRunbookIds().join(", ")}).`,
    inputSchema: runbookInputSchema,
    outputSchema: z.record(z.string(), z.unknown()),
    jsonSchemaParameters: {
      type: "object",
      properties: {
        runbookId: {
          type: "string",
          enum: listOperationalRunbookIds(),
          description: "Allowlisted runbook identifier.",
        },
      },
      required: ["runbookId"],
      additionalProperties: false,
    },
    requiredScope: "platform:operations:read",
    timeoutMs: 1_000,
    maxOutputBytes: 8_192,
    evidenceClassification: "runbook",
    execute: async (input) => {
      const runbook = getOperationalRunbook(input.runbookId as OperationalRunbookId);
      return {
        scope: `platform:runbook:${runbook.id}`,
        availability: "available",
        source: `Allowlisted in-code operational runbook registry (v${runbook.version})`,
        freshness: `version_${runbook.version}`,
        limitations: [
          "Runbook steps are recommendations for authorized human operators and are never auto-executed by the agent.",
        ],
        summary: `Retrieved runbook "${runbook.title}" (v${runbook.version}).`,
        data: {
          runbook,
        },
      };
    },
  });

  return registry;
}
