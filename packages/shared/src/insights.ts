import { z } from "zod";

const uuid = z.string().uuid();
const isoTimestamp = z.string().datetime({ offset: true });
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const monetaryValue = z.string().regex(/^(0|[1-9]\d*)$/);
const signedMonetaryValue = z.string().regex(/^-?(0|[1-9]\d*)$/);
const paymentProvider = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
const preset = z.enum(["7d", "30d", "90d"]);

export const insightsProviderModeSchema = z.enum(["rules", "ollama", "openai_compatible"]);
export const insightsAnswerStatusSchema = z.enum([
  "answered",
  "insufficient_data",
  "unsupported_question",
  "provider_unavailable",
]);
export const insightSeveritySchema = z.enum(["info", "attention", "warning"]);
export const insightTypeSchema = z.enum([
  "material_revenue_increase",
  "material_revenue_decrease",
  "success_rate_deterioration",
  "failure_concentration",
  "unusual_transaction_volume",
  "unusual_revenue_activity",
  "pending_payment_accumulation",
  "pending_fee_accumulation",
  "crypto_investigation_required",
  "provider_performance_difference",
]);
export const insightsNarrativeCategorySchema = z.enum([
  "revenue_overview",
  "revenue_change",
  "provider_performance",
  "pending_activity",
  "fee_analysis",
  "anomaly_review",
  "investigation_summary",
  "insufficient_data",
  "unsupported_request",
]);
export const insightsRecommendationIdSchema = z.enum([
  "review_pending_payments",
  "inspect_crypto_investigations",
  "compare_provider_failures",
  "review_fee_reconciliation",
  "collect_more_history",
  "review_revenue_drivers",
  "review_volume_spike",
  "no_immediate_action",
]);
export const financialClaimIdSchema = z.enum([
  "dataset_empty",
  "revenue_recorded",
  "revenue_increased",
  "revenue_decreased",
  "revenue_unchanged",
  "revenue_prior_zero_baseline",
  "net_revenue_complete",
  "net_revenue_incomplete_pending_fees",
  "fees_recorded",
  "fees_pending_accumulation",
  "success_rate_recorded",
  "success_rate_unavailable",
  "success_rate_deteriorated",
  "failure_concentration_high",
  "provider_comparison_available",
  "provider_comparison_insufficient",
  "pending_payments_present",
  "pending_payments_none",
  "anomaly_revenue_unusual",
  "anomaly_volume_unusual",
  "anomaly_normal_baseline",
  "anomaly_insufficient_history",
  "anomaly_zero_variance",
  "crypto_investigations_present",
  "crypto_investigations_none",
]);
export const financialFactIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]{2,79}$/);
export const financialFactUnitSchema = z.enum([
  "usd_minor",
  "count",
  "percent",
  "percentage_points",
  "status",
]);
export const financialFactAvailabilitySchema = z.enum(["available", "unavailable", "incomplete"]);

export const insightsIntervalSchema = z
  .object({
    start: isoTimestamp,
    end: isoTimestamp,
    previousStart: isoTimestamp,
    previousEnd: isoTimestamp,
    durationDays: z.number().int().min(1).max(90),
    partialCurrentDayIncluded: z.boolean(),
  })
  .strict();

export const financialFactSchema = z
  .object({
    id: financialFactIdSchema,
    metricType: z.string().min(1).max(64),
    value: z.string().max(64).nullable(),
    displayValue: z.string().min(1).max(160),
    unit: financialFactUnitSchema,
    currency: z.literal("USD").nullable(),
    period: z
      .object({
        start: isoTimestamp,
        end: isoTimestamp,
        previousStart: isoTimestamp,
        previousEnd: isoTimestamp,
      })
      .strict(),
    comparisonValue: z.string().max(64).nullable(),
    changeValue: z.string().max(64).nullable(),
    availability: financialFactAvailabilitySchema,
    methodology: z.string().min(1).max(240),
    provider: paymentProvider.nullable(),
    sourceTimestamp: isoTimestamp,
  })
  .strict();

export const providerPerformanceMetricSchema = z
  .object({
    provider: paymentProvider,
    totalPayments: z.number().int().nonnegative(),
    successfulPayments: z.number().int().nonnegative(),
    failedPayments: z.number().int().nonnegative(),
    pendingPayments: z.number().int().nonnegative(),
    grossRevenueMinor: monetaryValue,
    knownFeesMinor: monetaryValue,
    pendingFeePayments: z.number().int().nonnegative(),
    successRate: z.number().min(0).max(100).nullable(),
    failureRate: z.number().min(0).max(100).nullable(),
    averageSuccessfulValueMinor: monetaryValue.nullable(),
  })
  .strict();

export const anomalyStatusSchema = z.enum([
  "normal",
  "unusual_activity",
  "insufficient_history",
  "zero_variance",
]);
export const anomalyMetricSchema = z.enum(["daily_gross_revenue", "daily_payment_volume"]);

export const anomalyDetectionResultSchema = z
  .object({
    metric: anomalyMetricSchema,
    status: anomalyStatusSchema,
    evaluatedDate: isoDate.nullable(),
    observedValue: monetaryValue.nullable(),
    baselineMedian: monetaryValue.nullable(),
    baselineMad: monetaryValue.nullable(),
    baselineObservationCount: z.number().int().nonnegative(),
    modifiedZScore: z.number().finite().nullable(),
    threshold: z.number().positive(),
    method: z.literal("rolling_median_mad"),
    lookbackDays: z.number().int().positive(),
    explanation: z.string().min(1).max(320),
  })
  .strict();

export const detectedInsightSchema = z
  .object({
    id: z.string().min(3).max(80),
    type: insightTypeSchema,
    severity: insightSeveritySchema,
    title: z.string().min(1).max(160),
    explanation: z.string().min(1).max(600),
    detectionRule: z.string().min(1).max(240),
    suggestedAction: z.string().min(1).max(240),
    recommendationId: insightsRecommendationIdSchema,
    factIds: z.array(financialFactIdSchema).min(1).max(12),
    uncertaintyNote: z.string().max(240).nullable(),
  })
  .strict();

export const financialAnalysisPreviousPeriodSchema = z
  .object({
    grossRevenueMinor: monetaryValue,
    knownFeesMinor: monetaryValue,
    netRevenueMinor: monetaryValue,
    netRevenueComplete: z.boolean(),
    pendingFeePayments: z.number().int().nonnegative(),
    totalPayments: z.number().int().nonnegative(),
    successfulPayments: z.number().int().nonnegative(),
    failedPayments: z.number().int().nonnegative(),
    pendingPayments: z.number().int().nonnegative(),
    successRate: z.number().min(0).max(100).nullable(),
  })
  .strict();

export const financialAnalysisChangesSchema = z
  .object({
    grossRevenueDeltaMinor: signedMonetaryValue,
    grossRevenueChangePercent: z.number().finite().nullable(),
    totalPaymentsDelta: z.number().int(),
    totalPaymentsChangePercent: z.number().finite().nullable(),
    successRateChangePp: z.number().finite().nullable(),
  })
  .strict();

export const financialAnalysisSummarySchema = z
  .object({
    currency: z.literal("USD"),
    interval: insightsIntervalSchema,
    isEmptyDataset: z.boolean(),
    grossRevenueMinor: monetaryValue,
    knownFeesMinor: monetaryValue,
    netRevenueMinor: monetaryValue,
    netRevenueComplete: z.boolean(),
    pendingFeePayments: z.number().int().nonnegative(),
    totalPayments: z.number().int().nonnegative(),
    successfulPayments: z.number().int().nonnegative(),
    failedPayments: z.number().int().nonnegative(),
    pendingPayments: z.number().int().nonnegative(),
    outstandingPendingVolumeMinor: monetaryValue,
    successRate: z.number().min(0).max(100).nullable(),
    failureRate: z.number().min(0).max(100).nullable(),
    averageSuccessfulValueMinor: monetaryValue.nullable(),
    previousPeriod: financialAnalysisPreviousPeriodSchema,
    changes: financialAnalysisChangesSchema,
    investigationRequiredCryptoCount: z.number().int().nonnegative(),
    providerBreakdown: z.array(providerPerformanceMetricSchema),
  })
  .strict();

export const financialContextSnapshotSchema = z
  .object({
    contextSchemaVersion: z.string().min(1).max(32),
    promptTemplateVersion: z.string().min(1).max(32),
    merchantId: uuid,
    currency: z.literal("USD"),
    sourceDataAt: isoTimestamp,
    contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    analysis: financialAnalysisSummarySchema,
    anomalies: z.array(anomalyDetectionResultSchema),
    insights: z.array(detectedInsightSchema),
    facts: z.array(financialFactSchema),
  })
  .strict();

export const insightsNarrativeSectionSchema = z
  .object({
    title: z.string().min(1).max(120),
    statement: z.string().min(1).max(600),
    factIds: z.array(financialFactIdSchema).max(12),
  })
  .strict();

export const insightsTokenUsageSchema = z
  .object({
    promptTokens: z.number().int().nonnegative().nullable(),
    completionTokens: z.number().int().nonnegative().nullable(),
    totalTokens: z.number().int().nonnegative().nullable(),
  })
  .strict();

export const insightsNarrativeResponseSchema = z
  .object({
    status: insightsAnswerStatusSchema,
    providerMode: insightsProviderModeSchema,
    authoritativeProvider: insightsProviderModeSchema,
    isLlmGenerated: z.boolean(),
    fallbackUsed: z.boolean(),
    fallbackReason: z.string().max(120).nullable(),
    model: z.string().max(120).nullable(),
    category: insightsNarrativeCategorySchema,
    claimIds: z.array(financialClaimIdSchema).max(10).default([]),
    summary: z.string().min(1).max(1200),
    modelNote: z.string().max(260).nullable().default(null),
    sections: z.array(insightsNarrativeSectionSchema).max(6),
    evidenceFactIds: z.array(financialFactIdSchema).max(20),
    recommendationIds: z.array(insightsRecommendationIdSchema).max(6),
    suggestedActions: z.array(z.string().min(1).max(240)).max(6),
    dataLimitations: z.array(z.string().min(1).max(240)).max(8),
    disclaimer: z.string().min(1).max(320),
    generatedAt: isoTimestamp,
    contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    contextSchemaVersion: z.string().min(1).max(32),
    promptTemplateVersion: z.string().min(1).max(32),
    usage: insightsTokenUsageSchema.nullable(),
  })
  .strict();

export const insightsPeriodQuerySchema = z
  .object({
    preset: preset.optional(),
    start: isoDate.optional(),
    end: isoDate.optional(),
    currency: z.literal("USD").default("USD"),
  })
  .strict()
  .refine((value) => !(value.preset && (value.start || value.end)), {
    message: "Use either a preset or explicit dates",
  })
  .refine((value) => (!value.start && !value.end) || Boolean(value.start && value.end), {
    message: "Both start and end are required",
  });

export const insightsRefreshRequestSchema = insightsPeriodQuerySchema;

export const insightsAskRequestSchema = z
  .object({
    question: z.string().trim().min(1, "Enter a financial question").max(1000),
    preset: preset.optional(),
    start: isoDate.optional(),
    end: isoDate.optional(),
    currency: z.literal("USD").default("USD"),
  })
  .strict()
  .refine((value) => !(value.preset && (value.start || value.end)), {
    message: "Use either a preset or explicit dates",
  })
  .refine((value) => (!value.start && !value.end) || Boolean(value.start && value.end), {
    message: "Both start and end are required",
  });

export const insightsFreshnessSchema = z
  .object({
    sourceDataAt: isoTimestamp,
    generatedAt: isoTimestamp,
    expiresAt: isoTimestamp.nullable(),
    cacheHit: z.boolean(),
    stale: z.boolean(),
  })
  .strict();

export const insightsOverviewResponseSchema = z
  .object({
    context: financialContextSnapshotSchema,
    narrative: insightsNarrativeResponseSchema,
    freshness: insightsFreshnessSchema,
  })
  .strict();

export const insightsAskResponseSchema = z
  .object({
    merchantId: uuid,
    currency: z.literal("USD"),
    interval: insightsIntervalSchema,
    facts: z.array(financialFactSchema),
    anomalies: z.array(anomalyDetectionResultSchema),
    insights: z.array(detectedInsightSchema),
    narrative: insightsNarrativeResponseSchema,
    freshness: insightsFreshnessSchema,
  })
  .strict();

export const insightsRefreshResponseSchema = z
  .object({
    queued: z.boolean(),
    mode: z.enum(["async", "sync_fallback"]),
    snapshotStatus: z.enum(["pending", "ready", "failed"]),
    jobId: z.string().max(160).nullable(),
    contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    generatedAt: isoTimestamp.nullable(),
  })
  .strict();

export const insightsStatusResponseSchema = z
  .object({
    merchantId: uuid,
    configuredProvider: insightsProviderModeSchema,
    model: z.string().max(120).nullable(),
    providerAvailable: z.boolean(),
    providerReason: z.string().max(120).nullable(),
    snapshotStatus: z.enum(["none", "pending", "ready", "failed"]),
    lastSourceDataAt: isoTimestamp.nullable(),
    lastGeneratedAt: isoTimestamp.nullable(),
    lastExpiresAt: isoTimestamp.nullable(),
    queueHealthy: z.boolean(),
    metrics: z
      .object({
        requestsTotal: z.number().int().nonnegative(),
        cacheHits: z.number().int().nonnegative(),
        cacheMisses: z.number().int().nonnegative(),
        validationFailures: z.number().int().nonnegative(),
        fallbackCount: z.number().int().nonnegative(),
        rateLimitRejections: z.number().int().nonnegative(),
        backgroundRefreshes: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export type InsightsProviderMode = z.infer<typeof insightsProviderModeSchema>;
export type InsightsAnswerStatus = z.infer<typeof insightsAnswerStatusSchema>;
export type InsightSeverity = z.infer<typeof insightSeveritySchema>;
export type InsightType = z.infer<typeof insightTypeSchema>;
export type InsightsNarrativeCategory = z.infer<typeof insightsNarrativeCategorySchema>;
export type InsightsRecommendationId = z.infer<typeof insightsRecommendationIdSchema>;
export type FinancialClaimId = z.infer<typeof financialClaimIdSchema>;
export type FinancialFact = z.infer<typeof financialFactSchema>;
export type ProviderPerformanceMetric = z.infer<typeof providerPerformanceMetricSchema>;
export type AnomalyDetectionResult = z.infer<typeof anomalyDetectionResultSchema>;
export type DetectedInsight = z.infer<typeof detectedInsightSchema>;
export type FinancialAnalysisSummary = z.infer<typeof financialAnalysisSummarySchema>;
export type FinancialContextSnapshot = z.infer<typeof financialContextSnapshotSchema>;
export type InsightsNarrativeResponse = z.infer<typeof insightsNarrativeResponseSchema>;
export type InsightsPeriodQuery = z.infer<typeof insightsPeriodQuerySchema>;
export type InsightsRefreshRequest = z.infer<typeof insightsRefreshRequestSchema>;
export type InsightsAskRequest = z.infer<typeof insightsAskRequestSchema>;
export type InsightsOverviewResponse = z.infer<typeof insightsOverviewResponseSchema>;
export type InsightsAskResponse = z.infer<typeof insightsAskResponseSchema>;
export type InsightsRefreshResponse = z.infer<typeof insightsRefreshResponseSchema>;
export type InsightsStatusResponse = z.infer<typeof insightsStatusResponseSchema>;
