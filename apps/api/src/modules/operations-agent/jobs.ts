import { randomUUID } from "node:crypto";
import { Queue, type Job } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { z } from "zod";
import { FLOWLEDGER_QUEUE_PREFIX } from "../jobs/constants.js";
import {
  OperationsConcurrencyError,
  type DistributedOperationsConcurrencyLimiter,
} from "./concurrency.js";
import { runBoundedOperationsAgentLoop } from "./executor.js";
import { DEFAULT_OWNERSHIP_LEASE_MS } from "./repository.js";
import type { OperationsTelemetry } from "./telemetry.js";
import { FLOWLEDGER_OPERATIONS_QUEUE_NAME } from "./tools/collectors.js";
import type { OperationsToolRegistry } from "./tools/registry.js";
import type {
  OperationsAgentProvider,
  OperationsRepository,
  ToolAuthorizationScope,
} from "./types.js";

export const OPERATIONS_JOB_NAME = "operations.investigate";

export const operationsJobPayloadSchema = z
  .object({
    investigationId: z.string().uuid(),
    requestedByUserId: z.string().uuid(),
  })
  .strict();

export type OperationsJobPayload = z.infer<typeof operationsJobPayloadSchema>;

export interface OperationsJobQueueOptions {
  connection: Redis;
  logger: Logger;
  producerTimeoutMs: number;
  removeOnComplete: number;
  removeOnFail: number;
}

export class OperationsJobQueue {
  readonly queue: Queue;
  private readonly producerTimeoutMs: number;

  constructor(options: OperationsJobQueueOptions) {
    this.producerTimeoutMs = options.producerTimeoutMs;
    this.queue = new Queue(FLOWLEDGER_OPERATIONS_QUEUE_NAME, {
      connection: options.connection,
      prefix: FLOWLEDGER_QUEUE_PREFIX,
      defaultJobOptions: {
        // Expensive LLM investigations are not blindly retried; interrupted runs are marked explicitly.
        attempts: 1,
        removeOnComplete: { count: options.removeOnComplete },
        removeOnFail: { count: options.removeOnFail },
      },
    });
  }

  jobIdFor(investigationId: string): string {
    return `ops_inv_${investigationId}`;
  }

  async hasJob(investigationId: string): Promise<boolean> {
    const existing = await this.queue.getJob(this.jobIdFor(investigationId));
    return existing !== undefined && existing !== null;
  }

  async enqueueInvestigation(payload: OperationsJobPayload): Promise<void> {
    const validated = operationsJobPayloadSchema.parse(payload);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.queue.add(OPERATIONS_JOB_NAME, validated, {
          jobId: this.jobIdFor(validated.investigationId),
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("OPERATIONS_QUEUE_TIMEOUT")),
            this.producerTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export interface OperationsQueueReconciliationOptions {
  ownershipLeaseMs?: number;
  rediscoverQueuedAfterMs?: number;
  maxQueuedAgeMs?: number;
  logger?: Logger;
}

/**
 * Bounded PostgreSQL-backed recovery sweep for Operations Agent investigations:
 * 1. Marks genuinely orphaned `running` investigations (whose ownership lease expired) as `worker_interrupted`
 *    without touching healthy peer workers' active investigations.
 * 2. Rediscovers `queued` investigations missing from BullMQ (e.g. after isolated Redis queue-state loss or
 *    API crash between DB commit and enqueue) and re-enqueues them idempotently using deterministic job IDs.
 * 3. Expires unrecoverably stale `queued` investigations past `maxQueuedAgeMs` so rows never stay stranded.
 */
export async function reconcileOperationsQueue(
  repository: Pick<
    OperationsRepository,
    | "markOrphanedRunningInvestigationsInterrupted"
    | "findRediscoverableQueuedInvestigations"
    | "expireStaleQueuedInvestigations"
    | "recordAuditEvent"
  >,
  jobQueue: Pick<OperationsJobQueue, "hasJob" | "enqueueInvestigation">,
  options: OperationsQueueReconciliationOptions = {},
): Promise<{
  interruptedRunning: number;
  rediscoveredQueued: number;
  expiredQueued: number;
}> {
  const ownershipLeaseMs = options.ownershipLeaseMs ?? DEFAULT_OWNERSHIP_LEASE_MS;
  const rediscoverQueuedAfterMs = options.rediscoverQueuedAfterMs ?? 10_000;
  const maxQueuedAgeMs = options.maxQueuedAgeMs ?? 5 * 60 * 1_000;

  const interruptedRunning = await repository
    .markOrphanedRunningInvestigationsInterrupted("worker_interrupted", ownershipLeaseMs)
    .catch(() => 0);

  let rediscoveredQueued = 0;
  try {
    const candidates = await repository.findRediscoverableQueuedInvestigations(
      rediscoverQueuedAfterMs,
      maxQueuedAgeMs,
      20,
    );
    for (const item of candidates) {
      const existsInQueue = await jobQueue.hasJob(item.id).catch(() => true);
      if (!existsInQueue) {
        await jobQueue.enqueueInvestigation({
          investigationId: item.id,
          requestedByUserId: item.requestedByUserId,
        });
        await repository
          .recordAuditEvent({
            investigationId: item.id,
            actorUserId: item.requestedByUserId,
            eventType: "investigation_queued_rediscovered",
          })
          .catch(() => undefined);
        rediscoveredQueued += 1;
      }
    }
  } catch (error) {
    options.logger?.warn(
      { errorType: error instanceof Error ? error.name : "Error" },
      "Operations queued investigation rediscovery sweep skipped due to transient error",
    );
  }

  const expiredQueued = await repository
    .expireStaleQueuedInvestigations(maxQueuedAgeMs)
    .catch(() => 0);

  return { interruptedRunning, rediscoveredQueued, expiredQueued };
}

export interface OperationsJobHandlerDependencies {
  repository: OperationsRepository;
  provider: OperationsAgentProvider;
  fallbackProvider: OperationsAgentProvider;
  registry: OperationsToolRegistry;
  concurrencyLimiter: DistributedOperationsConcurrencyLimiter;
  telemetry: OperationsTelemetry;
  logger: Logger;
  ownershipLeaseMs?: number;
  ownershipRenewIntervalMs?: number;
  cancelPollIntervalMs?: number;
}

const OPERATOR_SCOPES: ReadonlySet<ToolAuthorizationScope> = new Set(["platform:operations:read"]);

export class OperationsJobHandler {
  constructor(private readonly deps: OperationsJobHandlerDependencies) {}

  async process(job: Job, shutdownSignal: AbortSignal): Promise<void> {
    const parsed = operationsJobPayloadSchema.safeParse(job.data);
    if (!parsed.success) {
      this.deps.logger.warn(
        { jobId: job.id },
        "Rejected malformed operations investigation job payload",
      );
      return;
    }

    const { investigationId, requestedByUserId } = parsed.data;
    const claimToken = `claim_${randomUUID()}`;

    // Idempotent atomic claim prevents concurrent workers from executing the same investigation twice.
    const claimed = await this.deps.repository.claimQueuedInvestigation(
      investigationId,
      claimToken,
    );
    if (!claimed) {
      this.deps.logger.info(
        { investigationId },
        "Skipping operations investigation that is already claimed, completed, or cancelled",
      );
      return;
    }

    // Revalidate operator authorization right before execution (handles revocation while queued).
    const stillAuthorized = await this.deps.repository.isActiveOperator(requestedByUserId);
    if (!stillAuthorized) {
      await this.deps.repository.completeInvestigation({
        id: investigationId,
        claimToken,
        status: "failed",
        terminationReason: "authorization_revoked",
        authoritativeProvider: null,
        model: claimed.model,
        isLlmGenerated: false,
        fallbackUsed: false,
        fallbackReason: null,
        usage: {
          iterationsUsed: 0,
          providerCalls: 0,
          toolCallsExecuted: 0,
          toolCallsRejected: 0,
          duplicateToolCallsSkipped: 0,
          totalDurationMs: 0,
          providerLatencyMs: 0,
        },
        report: null,
        evidence: [],
        trace: [],
      });
      this.deps.telemetry.recordFailed();
      this.deps.logger.warn(
        { investigationId },
        "Aborted queued operations investigation because operator authorization was revoked",
      );
      return;
    }

    // Acquire distributed global + per-operator + shared-provider concurrency lease (fail-closed on Redis outage).
    let lease;
    try {
      lease = await this.deps.concurrencyLimiter.acquire(requestedByUserId);
    } catch (error) {
      this.deps.telemetry.recordConcurrencyRejection();
      const reason =
        error instanceof OperationsConcurrencyError ? error.code : "limiter_unavailable";
      await this.deps.repository.completeInvestigation({
        id: investigationId,
        claimToken,
        status: "failed",
        terminationReason: "provider_unavailable",
        authoritativeProvider: null,
        model: claimed.model,
        isLlmGenerated: false,
        fallbackUsed: false,
        fallbackReason: reason,
        usage: {
          iterationsUsed: 0,
          providerCalls: 0,
          toolCallsExecuted: 0,
          toolCallsRejected: 0,
          duplicateToolCallsSkipped: 0,
          totalDurationMs: 0,
          providerLatencyMs: 0,
        },
        report: null,
        evidence: [],
        trace: [],
      });
      this.deps.telemetry.recordFailed();
      this.deps.logger.warn(
        { investigationId, reason },
        "Operations investigation rejected by distributed concurrency guard",
      );
      return;
    }

    const cancelController = new AbortController();
    let ownershipLost = false;
    const onShutdown = () => cancelController.abort();
    if (shutdownSignal.aborted) {
      cancelController.abort();
    } else {
      shutdownSignal.addEventListener("abort", onShutdown, { once: true });
    }

    const pollIntervalMs = this.deps.cancelPollIntervalMs ?? 500;
    const ownershipLeaseMs = this.deps.ownershipLeaseMs ?? DEFAULT_OWNERSHIP_LEASE_MS;
    const renewIntervalMs =
      this.deps.ownershipRenewIntervalMs ?? Math.max(250, Math.floor(ownershipLeaseMs / 4));

    const pollTimer = setInterval(() => {
      void Promise.all([
        this.deps.repository.isCancellationRequested(investigationId).catch(() => false),
        this.deps.repository.isActiveOperator(requestedByUserId).catch(() => true),
      ]).then(([cancelled, authorized]) => {
        if (cancelled || !authorized) {
          cancelController.abort();
        }
      });
    }, pollIntervalMs);
    pollTimer.unref();

    const renewTimer = setInterval(() => {
      void (async () => {
        const [dbRenewed, redisRenewed] = await Promise.all([
          this.deps.repository
            .renewInvestigationOwnership(investigationId, claimToken)
            .catch(() => false),
          lease.renew().catch(() => false),
        ]);
        if (!dbRenewed || !redisRenewed) {
          const cancelled = await this.deps.repository
            .isCancellationRequested(investigationId)
            .catch(() => false);
          if (!cancelled) {
            ownershipLost = true;
          }
          cancelController.abort();
        }
      })();
    }, renewIntervalMs);
    renewTimer.unref();

    try {
      const outcome = await runBoundedOperationsAgentLoop({
        investigationId,
        operatorUserId: requestedByUserId,
        question: claimed.question,
        budget: claimed.budget,
        provider: this.deps.provider,
        fallbackProvider: this.deps.fallbackProvider,
        registry: this.deps.registry,
        grantedScopes: OPERATOR_SCOPES,
        signal: cancelController.signal,
        isCancelledExternally: () => this.deps.repository.isCancellationRequested(investigationId),
        isAuthorizedOperator: () => this.deps.repository.isActiveOperator(requestedByUserId),
        isShutdownInterrupt: () => shutdownSignal.aborted,
        telemetry: this.deps.telemetry,
      });

      if (ownershipLost) {
        this.deps.logger.warn(
          { investigationId },
          "Discarding stale operations investigation outcome because execution ownership was lost",
        );
        return;
      }

      const finalStatus =
        shutdownSignal.aborted && outcome.status === "cancelled" ? "failed" : outcome.status;
      const finalTermination =
        shutdownSignal.aborted && outcome.terminationReason === "cancelled"
          ? "worker_interrupted"
          : outcome.terminationReason;

      const persisted = await this.deps.repository.completeInvestigation({
        id: investigationId,
        claimToken,
        status: finalStatus,
        terminationReason: finalTermination,
        authoritativeProvider: outcome.report ? outcome.authoritativeProvider : null,
        model: outcome.model,
        isLlmGenerated: outcome.isLlmGenerated,
        fallbackUsed: outcome.fallbackUsed,
        fallbackReason: outcome.fallbackReason,
        usage: outcome.usage,
        report: outcome.report,
        evidence: outcome.evidence,
        trace: outcome.trace,
      });

      // Handle cancellation race: if cancellation arrived right before final persistence, persist cancelled cleanly.
      if (!persisted && finalStatus !== "cancelled") {
        const cancelledNow = await this.deps.repository
          .isCancellationRequested(investigationId)
          .catch(() => false);
        if (cancelledNow) {
          await this.deps.repository.completeInvestigation({
            id: investigationId,
            claimToken,
            status: "cancelled",
            terminationReason: "cancelled",
            authoritativeProvider: null,
            model: outcome.model,
            isLlmGenerated: false,
            fallbackUsed: false,
            fallbackReason: null,
            usage: outcome.usage,
            report: null,
            evidence: outcome.evidence,
            trace: outcome.trace,
          });
          this.deps.telemetry.recordCancelled();
          this.deps.logger.info(
            { investigationId, status: "cancelled" },
            "Operations investigation finalized as cancelled after late cancellation race",
          );
          return;
        }
        this.deps.logger.warn(
          { investigationId },
          "Skipped operations investigation finalization because claim ownership was superseded",
        );
        return;
      }

      if (
        finalStatus === "completed" ||
        finalStatus === "completed_with_fallback" ||
        finalStatus === "inconclusive"
      ) {
        this.deps.telemetry.recordCompleted(outcome.fallbackUsed);
      } else if (finalStatus === "cancelled") {
        this.deps.telemetry.recordCancelled();
      } else if (finalStatus === "timed_out") {
        this.deps.telemetry.recordTimedOut();
      } else {
        this.deps.telemetry.recordFailed();
      }

      this.deps.logger.info(
        {
          investigationId,
          status: finalStatus,
          terminationReason: finalTermination,
          provider: outcome.authoritativeProvider,
          isLlmGenerated: outcome.isLlmGenerated,
          fallbackUsed: outcome.fallbackUsed,
          toolCallsExecuted: outcome.usage.toolCallsExecuted,
          durationMs: outcome.usage.totalDurationMs,
        },
        "Operations investigation finalized",
      );
    } finally {
      clearInterval(pollTimer);
      clearInterval(renewTimer);
      shutdownSignal.removeEventListener("abort", onShutdown);
      await lease.release();
    }
  }
}
