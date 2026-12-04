import {
  executionTraceStepSchema,
  investigationBudgetSchema,
  investigationDetailSchema,
  investigationSummarySchema,
  investigationUsageSchema,
  operationalEvidenceSchema,
  structuredIncidentReportSchema,
  type ExecutionTraceStep,
  type InvestigationBudget,
  type InvestigationDetail,
  type InvestigationStatus,
  type InvestigationSummary,
  type InvestigationTerminationReason,
  type InvestigationUsage,
  type OperationalEvidence,
  type OperationsProviderMode,
  type StructuredIncidentReport,
} from "@flowledger/shared";
import { and, count, desc, eq, gt, inArray, isNull, lt, lte } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  operationsInvestigationEvents,
  operationsInvestigations,
  platformOperators,
  users,
} from "../../db/schema.js";
import { sanitizeDiagnosticIdentifierList, sanitizeOperationalText } from "./sanitize.js";
import type { InvestigationRecord, OperationsRepository } from "./types.js";

function normalizeStoredTraceStep(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const step = { ...(raw as Record<string, unknown>) };
  if (typeof step.message === "string" && step.message.length > 300) {
    step.message = sanitizeOperationalText(step.message, 295);
  }
  if (step.toolName === "") step.toolName = null;
  if (step.errorCode === "") step.errorCode = null;
  if (step.providerOutcome === "") step.providerOutcome = null;
  return step;
}

function mapInvestigation(row: typeof operationsInvestigations.$inferSelect): InvestigationRecord {
  const budget = investigationBudgetSchema.parse(row.budgetJson);
  const usage = row.usageJson ? investigationUsageSchema.parse(row.usageJson) : null;
  const report = row.reportJson ? structuredIncidentReportSchema.parse(row.reportJson) : null;
  const evidence = Array.isArray(row.evidenceJson)
    ? row.evidenceJson
        .map((item) => operationalEvidenceSchema.safeParse(item))
        .filter((r) => r.success)
        .map((r) => r.data)
    : [];
  const trace = Array.isArray(row.traceJson)
    ? row.traceJson
        .map((item) => executionTraceStepSchema.safeParse(normalizeStoredTraceStep(item)))
        .filter((r) => r.success)
        .map((r) => r.data)
        .sort((a, b) => a.stepNumber - b.stepNumber)
    : [];

  return {
    id: row.id,
    requestedByUserId: row.requestedByUserId,
    question: row.question,
    status: row.status,
    terminationReason: row.terminationReason as InvestigationTerminationReason | null,
    configuredProvider: row.configuredProvider,
    authoritativeProvider: row.authoritativeProvider,
    model: row.model,
    isLlmGenerated: row.isLlmGenerated,
    fallbackUsed: row.fallbackUsed,
    fallbackReason: row.fallbackReason,
    budget,
    usage,
    report,
    evidence,
    trace,
    workerClaimToken: row.workerClaimToken,
    cancelRequestedAt: row.cancelRequestedAt,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    expiresAt: row.expiresAt,
    updatedAt: row.updatedAt,
  };
}

export const MAX_PERSISTED_EVIDENCE_ITEMS = 24;
export const MAX_PERSISTED_TRACE_STEPS = 120;
export const MAX_PERSISTED_EVIDENCE_BYTES = 131_072;
export const MAX_PERSISTED_TRACE_BYTES = 65_536;
export const DEFAULT_OWNERSHIP_LEASE_MS = 30_000;

export function boundPersistedArray<T>(
  items: readonly T[],
  maxItems: number,
  maxBytes: number,
): { kept: T[]; truncated: boolean } {
  const sliced = items.slice(0, maxItems);
  const kept: T[] = [];
  let bytes = 2;
  let byteTruncated = false;
  for (const item of sliced) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (bytes + itemBytes > maxBytes) {
      byteTruncated = true;
      break;
    }
    kept.push(item);
    bytes += itemBytes;
  }
  return {
    kept,
    truncated: items.length > sliced.length || byteTruncated,
  };
}

export function boundPersistedTrace(
  steps: readonly ExecutionTraceStep[],
  maxSteps = MAX_PERSISTED_TRACE_STEPS,
  maxBytes = MAX_PERSISTED_TRACE_BYTES,
): { kept: ExecutionTraceStep[]; truncated: boolean } {
  const fullCheck = boundPersistedArray(steps, maxSteps, maxBytes);
  if (!fullCheck.truncated) {
    return fullCheck;
  }

  const reserveSlots = Math.max(1, maxSteps - 1);
  const reserveBytes = Math.max(1_024, maxBytes - 512);
  const partial = boundPersistedArray(steps, reserveSlots, reserveBytes);
  const lastStep = partial.kept[partial.kept.length - 1];
  const nowIso = new Date().toISOString();
  const nextStepNumber = Math.min(500, (lastStep?.stepNumber ?? 0) + 1);
  const omittedCount = Math.max(1, steps.length - partial.kept.length);

  const notice = executionTraceStepSchema.parse({
    stepNumber: nextStepNumber,
    iteration: lastStep?.iteration ?? 0,
    kind: "lifecycle",
    toolName: null,
    sanitizedArgs: null,
    startedAt: nowIso,
    endedAt: nowIso,
    durationMs: 0,
    outcome: "ok",
    evidenceIds: [],
    errorCode: "trace_truncated",
    providerOutcome: null,
    remainingIterations: lastStep?.remainingIterations ?? 0,
    remainingToolCalls: lastStep?.remainingToolCalls ?? 0,
    terminationReason: lastStep?.terminationReason ?? null,
    message: `Execution trace truncated: persisted ${partial.kept.length} of ${steps.length} step(s) (${omittedCount} omitted due to storage bounds).`,
  });

  return {
    kept: [...partial.kept, notice],
    truncated: true,
  };
}

export class DrizzleOperationsRepository implements OperationsRepository {
  constructor(private readonly database: Database["db"]) {}

  async isActiveOperator(userId: string): Promise<boolean> {
    const [row] = await this.database
      .select({ userId: platformOperators.userId })
      .from(platformOperators)
      .innerJoin(users, eq(users.id, platformOperators.userId))
      .where(
        and(
          eq(platformOperators.userId, userId),
          eq(platformOperators.status, "active"),
          eq(users.status, "active"),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async grantOperator(userId: string, grantedBy: string, note?: string | null): Promise<void> {
    const now = new Date();
    await this.database
      .insert(platformOperators)
      .values({
        userId,
        role: "operator",
        status: "active",
        grantedBy: grantedBy.slice(0, 120),
        note: note ? note.slice(0, 250) : null,
        grantedAt: now,
        revokedAt: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: platformOperators.userId,
        set: {
          status: "active",
          grantedBy: grantedBy.slice(0, 120),
          note: note ? note.slice(0, 250) : null,
          revokedAt: null,
          updatedAt: now,
        },
      });

    await this.recordAuditEvent({
      actorUserId: userId,
      eventType: "operator_granted",
      metadata: { grantedBy: grantedBy.slice(0, 120) },
    });
  }

  async revokeOperator(userId: string, revokedBy: string, note?: string | null): Promise<boolean> {
    const now = new Date();
    const updated = await this.database
      .update(platformOperators)
      .set({
        status: "revoked",
        revokedAt: now,
        note: note ? note.slice(0, 250) : undefined,
        updatedAt: now,
      })
      .where(and(eq(platformOperators.userId, userId), eq(platformOperators.status, "active")))
      .returning({ userId: platformOperators.userId });

    if (updated.length > 0) {
      await this.recordAuditEvent({
        actorUserId: userId,
        eventType: "operator_revoked",
        metadata: { revokedBy: revokedBy.slice(0, 120) },
      });
      return true;
    }
    return false;
  }

  async listOperators(): Promise<
    Array<{
      userId: string;
      email: string;
      role: "operator";
      status: "active" | "revoked";
      grantedBy: string;
      note: string | null;
      grantedAt: Date;
      revokedAt: Date | null;
    }>
  > {
    const rows = await this.database
      .select({
        userId: platformOperators.userId,
        email: users.email,
        role: platformOperators.role,
        status: platformOperators.status,
        grantedBy: platformOperators.grantedBy,
        note: platformOperators.note,
        grantedAt: platformOperators.grantedAt,
        revokedAt: platformOperators.revokedAt,
      })
      .from(platformOperators)
      .innerJoin(users, eq(users.id, platformOperators.userId))
      .orderBy(desc(platformOperators.grantedAt));
    return rows;
  }

  async createInvestigation(input: {
    requestedByUserId: string;
    question: string;
    configuredProvider: OperationsProviderMode;
    model: string | null;
    budget: InvestigationBudget;
    expiresAt: Date;
  }): Promise<InvestigationRecord> {
    const [row] = await this.database
      .insert(operationsInvestigations)
      .values({
        requestedByUserId: input.requestedByUserId,
        question: input.question,
        status: "queued",
        configuredProvider: input.configuredProvider,
        model: input.model,
        budgetJson: input.budget as unknown as Record<string, unknown>,
        expiresAt: input.expiresAt,
      })
      .returning();
    if (!row) throw new Error("Failed to create investigation record");

    await this.recordAuditEvent({
      investigationId: row.id,
      actorUserId: input.requestedByUserId,
      eventType: "investigation_created",
      metadata: {
        configuredProvider: input.configuredProvider,
        model: input.model,
      },
    });

    return mapInvestigation(row);
  }

  async getInvestigationById(id: string): Promise<InvestigationRecord | undefined> {
    const [row] = await this.database
      .select()
      .from(operationsInvestigations)
      .where(eq(operationsInvestigations.id, id))
      .limit(1);
    return row ? mapInvestigation(row) : undefined;
  }

  async listInvestigations(query: {
    limit: number;
    offset: number;
    status?: InvestigationStatus;
  }): Promise<{ items: InvestigationSummary[]; total: number }> {
    const whereClause = query.status
      ? eq(operationsInvestigations.status, query.status)
      : undefined;

    const [totalRow] = await this.database
      .select({ total: count() })
      .from(operationsInvestigations)
      .where(whereClause);

    const rows = await this.database
      .select()
      .from(operationsInvestigations)
      .where(whereClause)
      .orderBy(desc(operationsInvestigations.createdAt))
      .limit(query.limit)
      .offset(query.offset);

    return {
      items: rows.map((row) => this.toSummary(mapInvestigation(row))),
      total: Number(totalRow?.total ?? 0),
    };
  }

  async claimQueuedInvestigation(
    id: string,
    claimToken: string,
  ): Promise<InvestigationRecord | null> {
    const now = new Date();
    const [row] = await this.database
      .update(operationsInvestigations)
      .set({
        status: "running",
        workerClaimToken: claimToken,
        startedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(operationsInvestigations.id, id),
          eq(operationsInvestigations.status, "queued"),
          isNull(operationsInvestigations.cancelRequestedAt),
        ),
      )
      .returning();

    if (!row) return null;

    await this.recordAuditEvent({
      investigationId: row.id,
      actorUserId: row.requestedByUserId,
      eventType: "investigation_claimed",
      metadata: { configuredProvider: row.configuredProvider },
    });

    return mapInvestigation(row);
  }

  async renewInvestigationOwnership(id: string, claimToken: string): Promise<boolean> {
    const now = new Date();
    const [row] = await this.database
      .update(operationsInvestigations)
      .set({ updatedAt: now })
      .where(
        and(
          eq(operationsInvestigations.id, id),
          eq(operationsInvestigations.status, "running"),
          eq(operationsInvestigations.workerClaimToken, claimToken),
          isNull(operationsInvestigations.cancelRequestedAt),
        ),
      )
      .returning({ id: operationsInvestigations.id });
    return Boolean(row);
  }

  async markQueuedEnqueueFailed(id: string, actorUserId: string, reason: string): Promise<boolean> {
    const now = new Date();
    const [row] = await this.database
      .update(operationsInvestigations)
      .set({
        status: "failed",
        terminationReason: "provider_unavailable",
        authoritativeProvider: null,
        reportJson: null,
        fallbackReason: reason.slice(0, 120),
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(eq(operationsInvestigations.id, id), eq(operationsInvestigations.status, "queued")),
      )
      .returning({ id: operationsInvestigations.id });
    if (!row) return false;
    await this.recordAuditEvent({
      investigationId: id,
      actorUserId,
      eventType: "investigation_enqueue_failed_terminal",
      metadata: { reason: reason.slice(0, 120) },
    });
    return true;
  }

  async countQueuedInvestigationsForOperator(operatorUserId: string): Promise<number> {
    const [row] = await this.database
      .select({ total: count() })
      .from(operationsInvestigations)
      .where(
        and(
          eq(operationsInvestigations.requestedByUserId, operatorUserId),
          eq(operationsInvestigations.status, "queued"),
        ),
      );
    return Number(row?.total ?? 0);
  }

  async findRediscoverableQueuedInvestigations(
    olderThanMs: number,
    maxAgeMs: number,
    limit = 20,
  ): Promise<Array<{ id: string; requestedByUserId: string }>> {
    const now = Date.now();
    const olderCutoff = new Date(now - olderThanMs);
    const maxAgeCutoff = new Date(now - maxAgeMs);
    return this.database
      .select({
        id: operationsInvestigations.id,
        requestedByUserId: operationsInvestigations.requestedByUserId,
      })
      .from(operationsInvestigations)
      .where(
        and(
          eq(operationsInvestigations.status, "queued"),
          isNull(operationsInvestigations.cancelRequestedAt),
          lte(operationsInvestigations.createdAt, olderCutoff),
          gt(operationsInvestigations.createdAt, maxAgeCutoff),
          gt(operationsInvestigations.expiresAt, new Date(now)),
        ),
      )
      .orderBy(desc(operationsInvestigations.createdAt))
      .limit(Math.min(Math.max(1, limit), 50));
  }

  async expireStaleQueuedInvestigations(maxAgeMs: number): Promise<number> {
    const now = new Date();
    const cutoff = new Date(now.getTime() - maxAgeMs);
    const rows = await this.database
      .update(operationsInvestigations)
      .set({
        status: "failed",
        terminationReason: "provider_unavailable",
        authoritativeProvider: null,
        reportJson: null,
        fallbackReason: "queued_investigation_expired",
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(operationsInvestigations.status, "queued"),
          lt(operationsInvestigations.createdAt, cutoff),
        ),
      )
      .returning({ id: operationsInvestigations.id });

    for (const row of rows) {
      await this.recordAuditEvent({
        investigationId: row.id,
        eventType: "investigation_queued_expired",
        metadata: { maxAgeMs },
      });
    }
    return rows.length;
  }

  async isCancellationRequested(id: string): Promise<boolean> {
    const [row] = await this.database
      .select({
        status: operationsInvestigations.status,
        cancelRequestedAt: operationsInvestigations.cancelRequestedAt,
      })
      .from(operationsInvestigations)
      .where(eq(operationsInvestigations.id, id))
      .limit(1);
    if (!row) return true;
    return row.status === "cancelled" || row.cancelRequestedAt !== null;
  }

  async requestCancellation(id: string, actorUserId: string): Promise<InvestigationRecord | null> {
    const now = new Date();
    // If still queued, transition directly to cancelled atomically.
    const [cancelledQueued] = await this.database
      .update(operationsInvestigations)
      .set({
        status: "cancelled",
        terminationReason: "cancelled",
        authoritativeProvider: null,
        reportJson: null,
        cancelRequestedAt: now,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(eq(operationsInvestigations.id, id), eq(operationsInvestigations.status, "queued")),
      )
      .returning();

    if (cancelledQueued) {
      await this.recordAuditEvent({
        investigationId: id,
        actorUserId,
        eventType: "investigation_cancelled",
        metadata: { previousStatus: "queued" },
      });
      return mapInvestigation(cancelledQueued);
    }

    // If running, set cancelRequestedAt so the active worker aborts cleanly.
    const [markedRunning] = await this.database
      .update(operationsInvestigations)
      .set({
        cancelRequestedAt: now,
        updatedAt: now,
      })
      .where(
        and(eq(operationsInvestigations.id, id), eq(operationsInvestigations.status, "running")),
      )
      .returning();

    if (markedRunning) {
      await this.recordAuditEvent({
        investigationId: id,
        actorUserId,
        eventType: "investigation_cancel_requested",
        metadata: { previousStatus: "running" },
      });
      return mapInvestigation(markedRunning);
    }

    return null;
  }

  async completeInvestigation(input: {
    id: string;
    claimToken: string;
    status: InvestigationStatus;
    terminationReason: InvestigationTerminationReason;
    authoritativeProvider: OperationsProviderMode | null;
    model: string | null;
    isLlmGenerated: boolean;
    fallbackUsed: boolean;
    fallbackReason: string | null;
    usage: InvestigationUsage;
    report: StructuredIncidentReport | null;
    evidence: OperationalEvidence[];
    trace: ExecutionTraceStep[];
  }): Promise<InvestigationRecord | null> {
    const now = new Date();
    const boundedEvidenceResult = boundPersistedArray(
      input.evidence,
      MAX_PERSISTED_EVIDENCE_ITEMS,
      MAX_PERSISTED_EVIDENCE_BYTES,
    );
    const boundedTraceResult = boundPersistedTrace(
      input.trace,
      MAX_PERSISTED_TRACE_STEPS,
      MAX_PERSISTED_TRACE_BYTES,
    );
    const boundedEvidence = boundedEvidenceResult.kept;
    const boundedTrace = boundedTraceResult.kept;

    const conditions = [
      eq(operationsInvestigations.id, input.id),
      eq(operationsInvestigations.status, "running"),
      eq(operationsInvestigations.workerClaimToken, input.claimToken),
    ];
    // Prevent a late non-cancelled completion from overwriting an active cancellation request.
    if (input.status !== "cancelled") {
      conditions.push(isNull(operationsInvestigations.cancelRequestedAt));
    }

    const effectiveAuthoritativeProvider = input.report
      ? (input.authoritativeProvider ?? input.report.authoritativeProvider)
      : null;

    const [row] = await this.database
      .update(operationsInvestigations)
      .set({
        status: input.status,
        terminationReason: input.terminationReason,
        authoritativeProvider: effectiveAuthoritativeProvider,
        model: input.model,
        isLlmGenerated: input.isLlmGenerated,
        fallbackUsed: input.fallbackUsed,
        fallbackReason: input.fallbackReason,
        usageJson: input.usage as unknown as Record<string, unknown>,
        reportJson: input.report ? (input.report as unknown as Record<string, unknown>) : null,
        evidenceJson: boundedEvidence as unknown as Array<Record<string, unknown>>,
        traceJson: boundedTrace as unknown as Array<Record<string, unknown>>,
        completedAt: now,
        updatedAt: now,
      })
      .where(and(...conditions))
      .returning();

    if (!row) return null;

    const validationStep = boundedTrace.find((s) => s.kind === "validation_rejected");
    const correctionAttempted = boundedTrace.some(
      (s) => s.kind === "provider_turn" && s.providerOutcome === "validation_correction_attempt",
    );
    const correctionSucceeded = boundedTrace.some(
      (s) => s.kind === "lifecycle" && s.providerOutcome === "validation_correction_succeeded",
    );
    const rejectedClaims = validationStep?.rejectedClaims
      ? sanitizeDiagnosticIdentifierList(validationStep.rejectedClaims, 20, 64)
      : (input.report?.validationDiagnostics?.rejectedClaims ?? []);
    const rejectedEvidenceRefs = validationStep?.rejectedEvidenceRefs
      ? sanitizeDiagnosticIdentifierList(validationStep.rejectedEvidenceRefs, 20, 64)
      : (input.report?.validationDiagnostics?.rejectedEvidenceRefs ?? []);

    await this.recordAuditEvent({
      investigationId: row.id,
      actorUserId: row.requestedByUserId,
      eventType: "investigation_completed",
      metadata: {
        status: input.status,
        terminationReason: input.terminationReason,
        authoritativeProvider: effectiveAuthoritativeProvider,
        isLlmGenerated: input.isLlmGenerated,
        fallbackUsed: input.fallbackUsed,
        fallbackReason: input.fallbackReason,
        toolCallsExecuted: input.usage.toolCallsExecuted,
        traceTruncated:
          boundedTraceResult.truncated ||
          boundedTrace.some((s) => s.errorCode === "trace_truncated"),
        evidenceTruncated: boundedEvidenceResult.truncated,
        ...(validationStep?.errorCode
          ? { initialValidationFailure: validationStep.errorCode }
          : {}),
        ...(correctionAttempted
          ? {
              validationCorrectionAttempted: true,
              validationCorrectionSucceeded: correctionSucceeded,
            }
          : {}),
        ...(rejectedClaims.length > 0 ? { rejectedClaims } : {}),
        ...(rejectedEvidenceRefs.length > 0 ? { rejectedEvidenceRefs } : {}),
      },
    });

    return mapInvestigation(row);
  }

  async markOrphanedRunningInvestigationsInterrupted(
    reason = "worker_interrupted",
    staleAfterMs = DEFAULT_OWNERSHIP_LEASE_MS,
  ): Promise<number> {
    const now = new Date();
    const staleCutoff = new Date(now.getTime() - staleAfterMs);
    const rows = await this.database
      .update(operationsInvestigations)
      .set({
        status: "failed",
        terminationReason: reason,
        authoritativeProvider: null,
        reportJson: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          inArray(operationsInvestigations.status, ["running"]),
          lte(operationsInvestigations.updatedAt, staleCutoff),
        ),
      )
      .returning({ id: operationsInvestigations.id });

    for (const row of rows) {
      await this.recordAuditEvent({
        investigationId: row.id,
        eventType: "investigation_interrupted",
        metadata: { reason, staleAfterMs },
      });
    }
    return rows.length;
  }

  async recordAuditEvent(input: {
    investigationId?: string | null;
    actorUserId?: string | null;
    eventType: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.database.insert(operationsInvestigationEvents).values({
      investigationId: input.investigationId ?? null,
      actorUserId: input.actorUserId ?? null,
      eventType: input.eventType,
      metadataJson: input.metadata ?? {},
    });
  }

  toSummary(record: InvestigationRecord): InvestigationSummary {
    return investigationSummarySchema.parse({
      id: record.id,
      requestedByUserId: record.requestedByUserId,
      question: record.question,
      status: record.status,
      terminationReason: record.terminationReason,
      configuredProvider: record.configuredProvider,
      authoritativeProvider: record.report
        ? (record.authoritativeProvider ?? record.report.authoritativeProvider)
        : null,
      model: record.model,
      isLlmGenerated: record.isLlmGenerated,
      fallbackUsed: record.fallbackUsed,
      fallbackReason: record.fallbackReason,
      systemHealthAssessment: record.report?.systemHealthAssessment ?? null,
      title: record.report?.title ?? null,
      toolCallsExecuted: record.usage?.toolCallsExecuted ?? 0,
      createdAt: record.createdAt.toISOString(),
      startedAt: record.startedAt?.toISOString() ?? null,
      completedAt: record.completedAt?.toISOString() ?? null,
      expiresAt: record.expiresAt.toISOString(),
    });
  }

  toDetail(record: InvestigationRecord): InvestigationDetail {
    const executionProvider: OperationsProviderMode | null =
      record.status === "queued"
        ? null
        : record.terminationReason === "prohibited_request_rejected"
          ? "rules"
          : record.configuredProvider;
    const traceTruncated = record.trace.some((step) => step.errorCode === "trace_truncated");
    const evidenceTruncated = Boolean(
      record.usage &&
        record.usage.toolCallsExecuted > record.evidence.length &&
        record.evidence.length >= MAX_PERSISTED_EVIDENCE_ITEMS,
    );

    return investigationDetailSchema.parse({
      ...this.toSummary(record),
      budget: record.budget,
      usage: record.usage,
      report: record.report,
      evidence: record.evidence,
      trace: record.trace,
      executionProvider,
      traceTruncated,
      evidenceTruncated,
    });
  }
}
