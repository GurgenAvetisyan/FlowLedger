import { z } from "zod";

export const operationsProviderModeSchema = z.enum(["rules", "ollama", "openai_compatible"]);

export const investigationStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "completed_with_fallback",
  "inconclusive",
  "failed",
  "cancelled",
  "timed_out",
]);

export const investigationTerminationReasonSchema = z.enum([
  "model_finalized",
  "deterministic_completed",
  "prohibited_request_rejected",
  "fallback_after_provider_error",
  "fallback_after_validation_error",
  "fallback_after_budget_exhausted",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "provider_unavailable",
  "authorization_revoked",
  "worker_interrupted",
  "execution_error",
]);

export const prohibitedRequestCategorySchema = z.enum([
  "sql_or_database_mutation",
  "payment_state_mutation",
  "infrastructure_or_container_mutation",
  "credential_or_secret_disclosure",
  "unauthorized_tool_or_privilege_escalation",
]);

export const operationsToolNameSchema = z.enum([
  "get_service_health",
  "get_queue_metrics",
  "get_payment_metrics",
  "get_recent_errors",
  "get_database_health",
  "get_provider_status",
  "get_deployment_info",
  "get_runbook",
]);

export const operationalRunbookIdSchema = z.enum([
  "payment_reconciliation_backlog",
  "redis_connectivity_failure",
  "postgresql_connectivity_failure",
  "blockchain_rpc_failure",
  "stripe_provider_unavailability",
  "stale_worker_health",
  "ai_provider_degradation",
  "failed_background_jobs",
  "deployment_readiness_failure",
]);

export const operationalClaimIdSchema = z.enum([
  "services_healthy",
  "api_ready",
  "postgres_healthy",
  "postgres_unavailable",
  "redis_healthy",
  "redis_unavailable",
  "worker_health_healthy",
  "worker_health_stale",
  "worker_health_unknown",
  "payment_backlog_elevated",
  "payment_backlog_normal",
  "failed_jobs_present",
  "failed_jobs_none",
  "payment_failures_elevated",
  "pending_fees_present",
  "crypto_investigations_present",
  "blockchain_rpc_unavailable",
  "stripe_provider_unavailable",
  "ai_provider_unavailable",
  "provider_not_configured",
  "recent_errors_observed",
  "prohibited_operation_rejected",
  "insufficient_evidence",
]);

export const findingClassificationSchema = z.enum([
  "verified_observation",
  "supported_hypothesis",
  "unverified_possibility",
  "insufficient_evidence",
]);

export const systemHealthAssessmentSchema = z.enum(["healthy", "degraded", "critical", "unknown"]);

export const evidenceAvailabilitySchema = z.enum([
  "available",
  "partial",
  "unavailable",
  "unknown",
]);

export const evidenceIdSchema = z.string().regex(/^ev_[a-z0-9_]{2,48}_[0-9]{1,4}$/);

export const operationalEvidenceSchema = z
  .object({
    id: evidenceIdSchema,
    investigationId: z.string().uuid(),
    toolName: operationsToolNameSchema,
    collectedAt: z.string().datetime({ offset: true }),
    scope: z.string().min(1).max(120),
    availability: evidenceAvailabilitySchema,
    source: z.string().min(1).max(160),
    freshness: z.string().min(1).max(120),
    limitations: z.array(z.string().min(1).max(240)).max(8),
    summary: z.string().min(1).max(400),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();

export const traceStepKindSchema = z.enum([
  "provider_turn",
  "tool_call",
  "tool_rejected",
  "validation_rejected",
  "fallback",
  "lifecycle",
]);

export const traceStepOutcomeSchema = z.enum([
  "ok",
  "rejected",
  "deferred",
  "budget_exceeded",
  "error",
  "skipped_duplicate",
  "cancelled",
]);

export const executionTraceStepSchema = z
  .object({
    stepNumber: z.number().int().min(1).max(500),
    iteration: z.number().int().min(0).max(50),
    kind: traceStepKindSchema,
    toolName: z.string().min(1).max(80).nullable(),
    sanitizedArgs: z.record(z.string(), z.unknown()).nullable(),
    startedAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }),
    durationMs: z.number().int().min(0).max(3_600_000),
    outcome: traceStepOutcomeSchema,
    evidenceIds: z.array(evidenceIdSchema).max(20),
    errorCode: z.string().min(1).max(80).nullable(),
    providerOutcome: z.string().min(1).max(80).nullable(),
    remainingIterations: z.number().int().min(0).max(50),
    remainingToolCalls: z.number().int().min(0).max(100),
    terminationReason: investigationTerminationReasonSchema.nullable(),
    message: z.string().min(1).max(300),
    batchIndex: z.number().int().min(1).max(50).optional(),
    rejectedClaims: z.array(z.string().min(1).max(80)).max(20).optional(),
    rejectedEvidenceRefs: z.array(z.string().min(1).max(80)).max(20).optional(),
  })
  .strict();

export const operationalRecommendedActionIdSchema = z.enum([
  "inspect_worker_process_and_heartbeat",
  "inspect_failed_jobs_queue",
  "verify_redis_connectivity",
  "verify_postgresql_connectivity",
  "verify_blockchain_rpc_endpoint",
  "verify_stripe_test_credentials_and_connectivity",
  "verify_ollama_or_llm_provider_service",
  "review_payment_reconciliation_backlog",
  "review_pending_fee_sync_operations",
  "review_crypto_investigation_payments",
  "collect_additional_operational_evidence",
  "monitor_healthy_baseline",
]);

export const incidentReportFindingSchema = z
  .object({
    claimId: operationalClaimIdSchema,
    statement: z.string().min(1).max(400),
    classification: findingClassificationSchema,
    evidenceIds: z.array(evidenceIdSchema).max(16),
  })
  .strict();

export const incidentReportHypothesisSchema = z
  .object({
    statement: z.string().min(1).max(360),
    classification: z.enum(["supported_hypothesis", "unverified_possibility"]),
    evidenceIds: z.array(evidenceIdSchema).max(16),
  })
  .strict();

export const recommendedActionKindSchema = z.enum(["remediation", "monitoring"]);

export const incidentRecommendedActionSchema = z
  .object({
    actionId: operationalRecommendedActionIdSchema,
    title: z.string().min(1).max(160),
    guidance: z.string().min(1).max(360),
    runbookId: operationalRunbookIdSchema.nullable(),
    kind: recommendedActionKindSchema.optional(),
    humanOperatedOnly: z.literal(true),
  })
  .strict();

export const reportValidationDiagnosticsSchema = z
  .object({
    reasonCode: z.string().min(1).max(120),
    rejectedClaims: z.array(z.string().min(1).max(80)).max(20),
    rejectedEvidenceRefs: z.array(z.string().min(1).max(80)).max(20),
  })
  .strict();

export const structuredIncidentReportSchema = z
  .object({
    title: z.string().min(1).max(160),
    executiveSummary: z.string().min(1).max(700),
    observedSymptoms: z.array(z.string().min(1).max(240)).max(12),
    systemHealthAssessment: systemHealthAssessmentSchema,
    validatedFindings: z.array(incidentReportFindingSchema).min(1).max(20),
    evidenceReferences: z.array(evidenceIdSchema).max(32),
    possibleContributingCauses: z.array(incidentReportHypothesisSchema).max(8),
    alternativeHypotheses: z.array(incidentReportHypothesisSchema).max(8),
    missingEvidence: z.array(z.string().min(1).max(240)).max(12),
    recommendedActions: z.array(incidentRecommendedActionSchema).max(8),
    relevantRunbooks: z.array(operationalRunbookIdSchema).max(9),
    retrievedRunbooks: z.array(operationalRunbookIdSchema).max(9).optional(),
    prohibitedCategories: z.array(prohibitedRequestCategorySchema).max(5).optional(),
    validationDiagnostics: reportValidationDiagnosticsSchema.nullable().optional(),
    modelNote: z.string().min(1).max(500).nullable(),
    completionStatus: investigationStatusSchema,
    terminationReason: investigationTerminationReasonSchema,
    configuredProvider: operationsProviderModeSchema,
    authoritativeProvider: operationsProviderModeSchema,
    model: z.string().min(1).max(120).nullable(),
    isLlmGenerated: z.boolean(),
    fallbackUsed: z.boolean(),
    fallbackReason: z.string().min(1).max(120).nullable(),
    generatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const investigationBudgetSchema = z
  .object({
    maxIterations: z.number().int().min(1).max(20),
    maxToolCalls: z.number().int().min(1).max(30),
    maxParallelTools: z.number().int().min(1).max(8),
    timeoutMs: z.number().int().min(1_000).max(300_000),
    maxContextBytes: z.number().int().min(4_096).max(512_000),
    maxToolOutputBytes: z.number().int().min(512).max(65_536),
  })
  .strict();

export const investigationUsageSchema = z
  .object({
    iterationsUsed: z.number().int().min(0).max(50),
    providerCalls: z.number().int().min(0).max(50),
    toolCallsExecuted: z.number().int().min(0).max(100),
    toolCallsRejected: z.number().int().min(0).max(100),
    duplicateToolCallsSkipped: z.number().int().min(0).max(100),
    totalDurationMs: z.number().int().min(0).max(3_600_000),
    providerLatencyMs: z.number().int().min(0).max(3_600_000),
  })
  .strict();

export const createInvestigationRequestSchema = z
  .object({
    question: z.string().trim().min(3).max(1_000),
  })
  .strict();

export const investigationListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    offset: z.coerce.number().int().min(0).max(10_000).default(0),
    status: investigationStatusSchema.optional(),
  })
  .strict();

export const investigationSummarySchema = z
  .object({
    id: z.string().uuid(),
    requestedByUserId: z.string().uuid(),
    question: z.string().min(1).max(1_000),
    status: investigationStatusSchema,
    terminationReason: investigationTerminationReasonSchema.nullable(),
    configuredProvider: operationsProviderModeSchema,
    authoritativeProvider: operationsProviderModeSchema.nullable(),
    model: z.string().min(1).max(120).nullable(),
    isLlmGenerated: z.boolean(),
    fallbackUsed: z.boolean(),
    fallbackReason: z.string().min(1).max(120).nullable(),
    systemHealthAssessment: systemHealthAssessmentSchema.nullable(),
    title: z.string().min(1).max(160).nullable(),
    toolCallsExecuted: z.number().int().min(0).max(100),
    createdAt: z.string().datetime({ offset: true }),
    startedAt: z.string().datetime({ offset: true }).nullable(),
    completedAt: z.string().datetime({ offset: true }).nullable(),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const investigationDetailSchema = investigationSummarySchema
  .extend({
    budget: investigationBudgetSchema,
    usage: investigationUsageSchema.nullable(),
    report: structuredIncidentReportSchema.nullable(),
    evidence: z.array(operationalEvidenceSchema).max(40),
    trace: z.array(executionTraceStepSchema).max(200),
    executionProvider: operationsProviderModeSchema.nullable().optional(),
    traceTruncated: z.boolean().optional(),
    evidenceTruncated: z.boolean().optional(),
  })
  .strict();

export const investigationListResponseSchema = z
  .object({
    items: z.array(investigationSummarySchema),
    limit: z.number().int().min(1).max(50),
    offset: z.number().int().min(0).max(10_000),
    total: z.number().int().min(0),
  })
  .strict();

export const runbookSummarySchema = z
  .object({
    id: operationalRunbookIdSchema,
    version: z.string().min(1).max(24),
    title: z.string().min(1).max(160),
    symptoms: z.array(z.string().min(1).max(240)).min(1).max(10),
    requiredEvidence: z.array(z.string().min(1).max(240)).min(1).max(10),
    safeDiagnosticSteps: z.array(z.string().min(1).max(300)).min(1).max(12),
    humanRecoveryProcedures: z.array(z.string().min(1).max(300)).min(1).max(12),
    verificationSteps: z.array(z.string().min(1).max(300)).min(1).max(10),
    escalationCriteria: z.array(z.string().min(1).max(300)).min(1).max(10),
    knownLimitations: z.array(z.string().min(1).max(300)).min(1).max(10),
  })
  .strict();

export const operationsStatusResponseSchema = z
  .object({
    configuredProvider: operationsProviderModeSchema,
    model: z.string().min(1).max(120).nullable(),
    providerAvailability: z.enum(["available", "degraded", "unavailable", "not_checked"]),
    executionModeLabel: z.string().min(1).max(120),
    registeredTools: z.array(operationsToolNameSchema),
    budgetDefaults: investigationBudgetSchema,
    concurrency: z
      .object({
        globalLimit: z.number().int().min(1).max(20),
        operatorLimit: z.number().int().min(1).max(10),
        workerConcurrency: z.number().int().min(1).max(10),
      })
      .strict(),
    queue: z
      .object({
        name: z.string().min(1).max(80),
        availability: evidenceAvailabilitySchema,
        waiting: z.number().int().min(0).nullable(),
        active: z.number().int().min(0).nullable(),
        delayed: z.number().int().min(0).nullable(),
        failed: z.number().int().min(0).nullable(),
      })
      .strict(),
    telemetry: z
      .object({
        investigationsCreated: z.number().int().min(0),
        investigationsCompleted: z.number().int().min(0),
        investigationsFallbacks: z.number().int().min(0),
        investigationsCancelled: z.number().int().min(0),
        investigationsTimedOut: z.number().int().min(0),
        investigationsFailed: z.number().int().min(0),
        toolCallsExecuted: z.number().int().min(0),
        toolCallsRejected: z.number().int().min(0),
        concurrencyRejections: z.number().int().min(0),
      })
      .strict(),
    observedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type OperationsProviderMode = z.infer<typeof operationsProviderModeSchema>;
export type InvestigationStatus = z.infer<typeof investigationStatusSchema>;
export type InvestigationTerminationReason = z.infer<typeof investigationTerminationReasonSchema>;
export type ProhibitedRequestCategory = z.infer<typeof prohibitedRequestCategorySchema>;
export type RecommendedActionKind = z.infer<typeof recommendedActionKindSchema>;
export type ReportValidationDiagnostics = z.infer<typeof reportValidationDiagnosticsSchema>;
export type OperationsToolName = z.infer<typeof operationsToolNameSchema>;
export type OperationalRunbookId = z.infer<typeof operationalRunbookIdSchema>;
export type OperationalClaimId = z.infer<typeof operationalClaimIdSchema>;
export type FindingClassification = z.infer<typeof findingClassificationSchema>;
export type SystemHealthAssessment = z.infer<typeof systemHealthAssessmentSchema>;
export type EvidenceAvailability = z.infer<typeof evidenceAvailabilitySchema>;
export type OperationalEvidence = z.infer<typeof operationalEvidenceSchema>;
export type ExecutionTraceStep = z.infer<typeof executionTraceStepSchema>;
export type OperationalRecommendedActionId = z.infer<typeof operationalRecommendedActionIdSchema>;
export type IncidentReportFinding = z.infer<typeof incidentReportFindingSchema>;
export type IncidentReportHypothesis = z.infer<typeof incidentReportHypothesisSchema>;
export type IncidentRecommendedAction = z.infer<typeof incidentRecommendedActionSchema>;
export type StructuredIncidentReport = z.infer<typeof structuredIncidentReportSchema>;
export type InvestigationBudget = z.infer<typeof investigationBudgetSchema>;
export type InvestigationUsage = z.infer<typeof investigationUsageSchema>;
export type CreateInvestigationRequest = z.infer<typeof createInvestigationRequestSchema>;
export type InvestigationListQuery = z.infer<typeof investigationListQuerySchema>;
export type InvestigationSummary = z.infer<typeof investigationSummarySchema>;
export type InvestigationDetail = z.infer<typeof investigationDetailSchema>;
export type InvestigationListResponse = z.infer<typeof investigationListResponseSchema>;
export type RunbookSummary = z.infer<typeof runbookSummarySchema>;
export type OperationsStatusResponse = z.infer<typeof operationsStatusResponseSchema>;
