import { and, eq } from "drizzle-orm";
import type { Job } from "bullmq";
import type { Logger } from "pino";
import type { Database } from "../../db/client.js";
import {
  checkoutSessions,
  paymentEvents,
  paymentProviderSessions,
  payments,
} from "../../db/schema.js";
import { logSanitizedError } from "../../logger.js";
import type { ProviderReconciliationService } from "../payment-providers/reconciliation-service.js";
import { classifyProviderError } from "../payment-providers/types.js";
import { DEFAULT_JOB_BATCH_SIZE, FLOWLEDGER_QUEUE_NAME, JOB_NAMES } from "./constants.js";
import type { JobDiscoveryService } from "./discovery.js";
import { PermanentJobError } from "./errors.js";
import { parseJobPayload } from "./payloads.js";
import { ReconciliationRetryTracker } from "./retry-tracker.js";
import {
  recordJobResult,
  recordReconciliation,
  tracedJob,
  tracedReconciliation,
} from "../observability/index.js";

type Db = Database["db"];

export interface JobHandlerDependencies {
  database: Db;
  discovery: JobDiscoveryService;
  reconciliation: ProviderReconciliationService;
  logger: Logger;
  defaultBatchSize: number;
  retryTracker?: ReconciliationRetryTracker;
  /**
   * When true (default), exhausting transient retry bounds escalates
   * `payment_provider_sessions.status` to `reconciliation_required` (never
   * mutating `payments.status`). Can be disabled in guarded legacy rollout mode.
   */
  escalateExhaustedRetries?: boolean;
}

export class PaymentJobHandlers {
  readonly retryTracker: ReconciliationRetryTracker;
  private readonly escalateExhaustedRetries: boolean;

  constructor(private readonly deps: JobHandlerDependencies) {
    this.retryTracker = deps.retryTracker ?? new ReconciliationRetryTracker();
    this.escalateExhaustedRetries = deps.escalateExhaustedRetries ?? true;
  }

  async process(job: Job): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    let parsed;
    try {
      parsed = parseJobPayload(job.name, job.data);
    } catch (error) {
      throw new PermanentJobError(error instanceof Error ? error.message : "Invalid job payload");
    }

    this.deps.logger.info(
      {
        jobId: job.id,
        jobName: parsed.name,
        attempt: job.attemptsMade + 1,
      },
      "Background job started",
    );

    try {
      const result = await tracedJob(FLOWLEDGER_QUEUE_NAME, parsed.name, () =>
        this.dispatch(parsed),
      );
      const durationSeconds = (Date.now() - startedAt) / 1000;
      recordJobResult({
        queue: FLOWLEDGER_QUEUE_NAME,
        job: parsed.name,
        outcome: "success",
        durationSeconds,
      });
      this.deps.logger.info(
        {
          jobId: job.id,
          jobName: parsed.name,
          durationMs: Date.now() - startedAt,
          ...result,
        },
        "Background job completed",
      );
      return result;
    } catch (error) {
      const durationSeconds = (Date.now() - startedAt) / 1000;
      const permanent = error instanceof PermanentJobError;
      recordJobResult({
        queue: FLOWLEDGER_QUEUE_NAME,
        job: parsed.name,
        outcome: permanent ? "permanent_failure" : "failure",
        durationSeconds,
      });
      logSanitizedError(this.deps.logger, "Background job failed", error, {
        jobId: String(job.id ?? ""),
        jobName: parsed.name,
        attempt: job.attemptsMade + 1,
      });
      throw error;
    }
  }

  private async dispatch(
    parsed: ReturnType<typeof parseJobPayload>,
  ): Promise<Record<string, unknown>> {
    switch (parsed.name) {
      case JOB_NAMES.paymentReconcile:
        return this.reconcileOne(parsed.data.checkoutSessionId);
      case JOB_NAMES.providerRecover:
        return this.reconcileOne(parsed.data.checkoutSessionId);
      case JOB_NAMES.paymentReconcileSweep:
        return this.sweepReconcile(parsed.data.batchSize);
      case JOB_NAMES.checkoutExpire:
        return this.expireCheckouts(parsed.data.batchSize);
      case JOB_NAMES.paymentFeeSync:
        return this.syncFees(parsed.data.batchSize);
      default: {
        const unreachable: never = parsed;
        void unreachable;
        throw new PermanentJobError("Unsupported job type");
      }
    }
  }

  private async reconcileOne(checkoutSessionId: string): Promise<Record<string, unknown>> {
    const now = new Date();
    const started = Date.now();
    const result = await tracedReconciliation("unknown", () =>
      this.deps.reconciliation.reconcileDetailed(checkoutSessionId, now),
    );
    recordReconciliation({
      provider: result.provider,
      outcome: result.outcome,
      durationSeconds: (Date.now() - started) / 1000,
    });
    if (result.outcome === "reconciled" || result.outcome === "skipped") {
      this.retryTracker.recordSuccess(checkoutSessionId);
      return {
        checkoutSessionId,
        provider: result.provider,
        providerStatus: result.status,
        outcome: result.outcome,
      };
    }
    if (result.outcome === "provider_unconfigured") {
      this.retryTracker.recordFailure(
        checkoutSessionId,
        result.provider,
        "unconfigured",
        result.diagnosticCode ?? "provider_unconfigured",
        now,
      );
      return {
        checkoutSessionId,
        provider: result.provider,
        providerStatus: result.status,
        outcome: result.outcome,
        diagnosticCode: result.diagnosticCode,
      };
    }
    if (result.outcome === "permanent_incompatibility") {
      this.retryTracker.recordFailure(
        checkoutSessionId,
        result.provider,
        "permanent",
        result.diagnosticCode ?? "provider_rejected",
        now,
      );
      throw new PermanentJobError(
        `Permanent provider incompatibility (${result.diagnosticCode ?? "provider_rejected"})`,
      );
    }
    this.retryTracker.recordFailure(
      checkoutSessionId,
      result.provider,
      "transient",
      result.diagnosticCode ?? "provider_unavailable",
      now,
    );
    throw result.error instanceof Error
      ? result.error
      : new Error("Transient provider reconciliation failure");
  }

  private async sweepReconcile(batchSize?: number): Promise<Record<string, unknown>> {
    const limit = batchSize ?? this.deps.defaultBatchSize ?? DEFAULT_JOB_BATCH_SIZE;
    const now = new Date();
    const skippedSessionIds = this.retryTracker.getSkippedSessionIds(now);
    const candidates = await this.deps.discovery.listRecoverableCheckoutSessions(limit, {
      excludeSessionIds: skippedSessionIds,
    });

    let processed = 0;
    const outcomes: string[] = [];
    const byProvider: Record<string, number> = {};

    for (const candidate of candidates) {
      const { checkoutSessionId } = candidate;
      byProvider[candidate.provider] = (byProvider[candidate.provider] ?? 0) + 1;
      try {
        const result = await this.deps.reconciliation.reconcileDetailed(checkoutSessionId, now);
        if (result.outcome === "reconciled" || result.outcome === "skipped") {
          this.retryTracker.recordSuccess(checkoutSessionId);
          outcomes.push(result.status);
        } else if (result.outcome === "provider_unconfigured") {
          const tracked = this.retryTracker.recordFailure(
            checkoutSessionId,
            result.provider,
            "unconfigured",
            result.diagnosticCode ?? "provider_unconfigured",
            now,
          );
          outcomes.push("provider_unconfigured");
          this.deps.logger.warn(
            {
              checkoutSessionId,
              provider: result.provider,
              diagnosticCode: result.diagnosticCode,
              nextRetryAt: tracked.nextRetryAt.toISOString(),
            },
            "Reconciliation deferred because original provider is unconfigured",
          );
        } else if (result.outcome === "permanent_incompatibility") {
          const tracked = this.retryTracker.recordFailure(
            checkoutSessionId,
            result.provider,
            "permanent",
            result.diagnosticCode ?? "provider_rejected",
            now,
          );
          outcomes.push("error");
          logSanitizedError(
            this.deps.logger,
            "Sweep reconciliation hit permanent provider incompatibility",
            result.error ?? new Error(result.diagnosticCode ?? "permanent_incompatibility"),
            {
              checkoutSessionId,
              provider: result.provider,
              diagnosticCode: result.diagnosticCode ?? "provider_rejected",
              attempts: tracked.attempts,
              quarantined: tracked.quarantined,
            },
          );
        } else {
          const tracked = this.retryTracker.recordFailure(
            checkoutSessionId,
            result.provider,
            "transient",
            result.diagnosticCode ?? "provider_unavailable",
            now,
          );
          if (
            this.escalateExhaustedRetries &&
            tracked.escalatedToManualReview &&
            candidate.paymentStatus !== "succeeded"
          ) {
            await this.deps.database
              .update(paymentProviderSessions)
              .set({ status: "reconciliation_required", lastAttemptAt: now, updatedAt: now })
              .where(eq(paymentProviderSessions.checkoutSessionId, checkoutSessionId));
          }
          outcomes.push("error");
          logSanitizedError(
            this.deps.logger,
            "Sweep reconciliation transient provider error",
            result.error ?? new Error(result.diagnosticCode ?? "provider_unavailable"),
            {
              checkoutSessionId,
              provider: result.provider,
              diagnosticCode: result.diagnosticCode ?? "provider_unavailable",
              attempts: tracked.attempts,
              nextRetryAt: tracked.nextRetryAt.toISOString(),
              quarantined: tracked.quarantined,
            },
          );
        }
      } catch (error) {
        const classified = classifyProviderError(error);
        this.retryTracker.recordFailure(
          checkoutSessionId,
          candidate.provider,
          classified.kind,
          classified.code,
          now,
        );
        outcomes.push("error");
        logSanitizedError(this.deps.logger, "Sweep reconciliation item failed", error, {
          checkoutSessionId,
          provider: candidate.provider,
          diagnosticCode: classified.code,
        });
      } finally {
        // Rotate unresolved rows so permanently stuck operations cannot starve newer work.
        await this.deps.database
          .update(paymentProviderSessions)
          .set({ updatedAt: new Date() })
          .where(eq(paymentProviderSessions.checkoutSessionId, checkoutSessionId));
        processed += 1;
      }
    }

    const diagnostics = this.retryTracker.getDiagnostics(now);
    return {
      processed,
      outcomes,
      byProvider,
      skippedCoolingDown: skippedSessionIds.size,
      quarantinedSessions: diagnostics.quarantinedSessions,
    };
  }

  private async expireCheckouts(batchSize?: number): Promise<Record<string, unknown>> {
    const limit = batchSize ?? this.deps.defaultBatchSize ?? DEFAULT_JOB_BATCH_SIZE;
    const now = new Date();
    const candidates = await this.deps.discovery.listExpiredCheckoutCandidates(limit, now);
    let checkoutMarkedExpired = 0;
    let reconciled = 0;
    let reconcileErrors = 0;
    let paymentsLeftOpen = 0;

    for (const candidate of candidates) {
      if (
        candidate.providerSessionId ||
        candidate.providerStatus === "creating" ||
        candidate.providerStatus === "indeterminate" ||
        candidate.providerStatus === "reconciliation_required" ||
        candidate.providerStatus === "created"
      ) {
        try {
          const result = await this.deps.reconciliation.reconcileDetailed(
            candidate.checkoutSessionId,
            now,
          );
          if (result.outcome === "reconciled" || result.outcome === "skipped") {
            reconciled += 1;
          } else {
            reconcileErrors += 1;
          }
        } catch (error) {
          reconcileErrors += 1;
          logSanitizedError(
            this.deps.logger,
            "Checkout expiration reconciliation item failed",
            error,
            {
              checkoutSessionId: candidate.checkoutSessionId,
              provider: candidate.provider ?? "unknown",
            },
          );
        }
      }

      // Canonical lock order inside transaction:
      // payment_provider_sessions -> checkout_sessions -> payments.
      const outcome = await this.deps.database.transaction(async (transaction) => {
        const [providerOperation] = await transaction
          .select({
            providerSessionId: paymentProviderSessions.providerSessionId,
            status: paymentProviderSessions.status,
          })
          .from(paymentProviderSessions)
          .where(eq(paymentProviderSessions.checkoutSessionId, candidate.checkoutSessionId))
          .for("update")
          .limit(1);

        const [checkoutRow] = await transaction
          .select({ id: checkoutSessions.id, status: checkoutSessions.status })
          .from(checkoutSessions)
          .where(eq(checkoutSessions.id, candidate.checkoutSessionId))
          .for("update")
          .limit(1);

        const [payment] = await transaction
          .select({ id: payments.id, status: payments.status })
          .from(payments)
          .where(eq(payments.id, candidate.paymentId))
          .for("update")
          .limit(1);

        if (!checkoutRow || !payment) {
          return { markedCheckoutExpired: false, leftOpen: false };
        }

        let markedCheckoutExpired = false;
        if (checkoutRow.status === "pending") {
          await transaction
            .update(checkoutSessions)
            .set({ status: "expired", updatedAt: now })
            .where(
              and(
                eq(checkoutSessions.id, candidate.checkoutSessionId),
                eq(checkoutSessions.status, "pending"),
              ),
            );
          markedCheckoutExpired = true;
        }

        // Local checkout access can expire while a payment remains open until the
        // provider confirms a terminal unpaid outcome. Never invent a failure or
        // expiration for a provider-backed payment solely because the local timestamp elapsed.
        if (
          payment.status === "succeeded" ||
          payment.status === "failed" ||
          payment.status === "expired"
        ) {
          return { markedCheckoutExpired, leftOpen: false };
        }

        const hasProviderSession =
          providerOperation?.providerSessionId != null ||
          providerOperation?.status === "creating" ||
          providerOperation?.status === "indeterminate" ||
          providerOperation?.status === "reconciliation_required" ||
          providerOperation?.status === "created";
        if (hasProviderSession) {
          return { markedCheckoutExpired, leftOpen: true };
        }

        // Never blindly expire an in-flight processing payment without provider evidence.
        if (payment.status !== "pending") {
          return { markedCheckoutExpired, leftOpen: true };
        }

        await transaction
          .update(payments)
          .set({ status: "expired", updatedAt: now, succeededAt: null })
          .where(eq(payments.id, payment.id));
        await transaction.insert(paymentEvents).values({
          paymentId: payment.id,
          previousStatus: payment.status,
          newStatus: "expired",
          eventType: "status_changed",
          createdAt: now,
        });
        return { markedCheckoutExpired, leftOpen: false };
      });

      if (outcome.markedCheckoutExpired) checkoutMarkedExpired += 1;
      if (outcome.leftOpen) paymentsLeftOpen += 1;
    }

    return {
      candidates: candidates.length,
      checkoutMarkedExpired,
      reconciled,
      reconcileErrors,
      paymentsLeftOpen,
    };
  }

  private async syncFees(batchSize?: number): Promise<Record<string, unknown>> {
    const limit = batchSize ?? this.deps.defaultBatchSize ?? DEFAULT_JOB_BATCH_SIZE;
    const ids = await this.deps.discovery.listPendingFeeCheckoutSessionIds(limit);
    let processed = 0;
    let errors = 0;
    for (const checkoutSessionId of ids) {
      try {
        await this.deps.reconciliation.reconcileDetailed(checkoutSessionId);
        processed += 1;
      } catch (error) {
        errors += 1;
        logSanitizedError(this.deps.logger, "Fee sync reconciliation item failed", error, {
          checkoutSessionId,
        });
      }
    }
    return { processed, errors };
  }
}
