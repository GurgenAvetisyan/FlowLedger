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
import { DEFAULT_JOB_BATCH_SIZE, JOB_NAMES } from "./constants.js";
import type { JobDiscoveryService } from "./discovery.js";
import { PermanentJobError } from "./errors.js";
import { parseJobPayload } from "./payloads.js";

type Db = Database["db"];

export interface JobHandlerDependencies {
  database: Db;
  discovery: JobDiscoveryService;
  reconciliation: ProviderReconciliationService;
  logger: Logger;
  defaultBatchSize: number;
}

export class PaymentJobHandlers {
  constructor(private readonly deps: JobHandlerDependencies) {}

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
      const result = await this.dispatch(parsed);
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
    const status = await this.deps.reconciliation.reconcile(checkoutSessionId);
    return { checkoutSessionId, providerStatus: status };
  }

  private async sweepReconcile(batchSize?: number): Promise<Record<string, unknown>> {
    const limit = batchSize ?? this.deps.defaultBatchSize ?? DEFAULT_JOB_BATCH_SIZE;
    const ids = await this.deps.discovery.listRecoverableCheckoutSessionIds(limit);
    let processed = 0;
    const outcomes: string[] = [];
    for (const checkoutSessionId of ids) {
      try {
        const status = await this.deps.reconciliation.reconcile(checkoutSessionId);
        outcomes.push(status);
      } catch (error) {
        outcomes.push("error");
        logSanitizedError(this.deps.logger, "Sweep reconciliation item failed", error, {
          checkoutSessionId,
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
    return { processed, outcomes };
  }

  private async expireCheckouts(batchSize?: number): Promise<Record<string, unknown>> {
    const limit = batchSize ?? this.deps.defaultBatchSize ?? DEFAULT_JOB_BATCH_SIZE;
    const now = new Date();
    const candidates = await this.deps.discovery.listExpiredCheckoutCandidates(limit, now);
    let checkoutMarkedExpired = 0;
    let reconciled = 0;
    let paymentsLeftOpen = 0;

    for (const candidate of candidates) {
      if (
        candidate.providerSessionId ||
        candidate.providerStatus === "creating" ||
        candidate.providerStatus === "indeterminate" ||
        candidate.providerStatus === "reconciliation_required" ||
        candidate.providerStatus === "created"
      ) {
        await this.deps.reconciliation.reconcile(candidate.checkoutSessionId, now);
        reconciled += 1;
      }

      const [payment] = await this.deps.database
        .select({
          id: payments.id,
          status: payments.status,
        })
        .from(payments)
        .where(eq(payments.id, candidate.paymentId))
        .limit(1);
      if (!payment) continue;

      const [providerOperation] = await this.deps.database
        .select({
          providerSessionId: paymentProviderSessions.providerSessionId,
          status: paymentProviderSessions.status,
        })
        .from(paymentProviderSessions)
        .where(eq(paymentProviderSessions.checkoutSessionId, candidate.checkoutSessionId))
        .limit(1);

      await this.deps.database
        .update(checkoutSessions)
        .set({ status: "expired", updatedAt: now })
        .where(
          and(
            eq(checkoutSessions.id, candidate.checkoutSessionId),
            eq(checkoutSessions.status, "pending"),
          ),
        );
      checkoutMarkedExpired += 1;

      // Local checkout access can expire while a payment remains open until the
      // provider confirms a terminal unpaid outcome. Never invent a failure for
      // Stripe solely because the local timestamp elapsed.
      if (
        payment.status === "succeeded" ||
        payment.status === "failed" ||
        payment.status === "expired"
      ) {
        continue;
      }
      const hasProviderSession =
        providerOperation?.providerSessionId != null ||
        providerOperation?.status === "creating" ||
        providerOperation?.status === "indeterminate" ||
        providerOperation?.status === "reconciliation_required" ||
        providerOperation?.status === "created";
      if (hasProviderSession) {
        paymentsLeftOpen += 1;
        continue;
      }

      await this.deps.database.transaction(async (transaction) => {
        const [locked] = await transaction
          .select({ id: payments.id, status: payments.status })
          .from(payments)
          .where(eq(payments.id, payment.id))
          .for("update")
          .limit(1);
        if (
          !locked ||
          locked.status === "succeeded" ||
          locked.status === "failed" ||
          locked.status === "expired"
        ) {
          return;
        }
        if (locked.status !== "pending" && locked.status !== "processing") return;
        await transaction
          .update(payments)
          .set({ status: "expired", updatedAt: now, succeededAt: null })
          .where(eq(payments.id, locked.id));
        await transaction.insert(paymentEvents).values({
          paymentId: locked.id,
          previousStatus: locked.status,
          newStatus: "expired",
          eventType: "status_changed",
          createdAt: now,
        });
      });
    }

    return { candidates: candidates.length, checkoutMarkedExpired, reconciled, paymentsLeftOpen };
  }

  private async syncFees(batchSize?: number): Promise<Record<string, unknown>> {
    const limit = batchSize ?? this.deps.defaultBatchSize ?? DEFAULT_JOB_BATCH_SIZE;
    const ids = await this.deps.discovery.listPendingFeeCheckoutSessionIds(limit);
    let processed = 0;
    for (const checkoutSessionId of ids) {
      await this.deps.reconciliation.reconcile(checkoutSessionId);
      processed += 1;
    }
    return { processed };
  }
}
