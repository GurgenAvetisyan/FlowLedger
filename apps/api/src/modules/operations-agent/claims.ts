import {
  operationalRecommendedActionIdSchema,
  operationalRunbookIdSchema,
  type FindingClassification,
  type IncidentRecommendedAction,
  type IncidentReportFinding,
  type IncidentReportHypothesis,
  type OperationalClaimId,
  type OperationalEvidence,
  type OperationalRecommendedActionId,
  type OperationalRunbookId,
  type ProhibitedRequestCategory,
  type SystemHealthAssessment,
} from "@flowledger/shared";
import { buildProhibitedRefusalStatement } from "./request-policy.js";

export const PAYMENT_BACKLOG_WAITING_THRESHOLD = 10;
export const PAYMENT_BACKLOG_AGE_SECONDS_THRESHOLD = 120;
export const PAYMENT_FAILURES_ELEVATED_THRESHOLD = 5;
export const STALE_EVIDENCE_AGE_MS = 5 * 60 * 1_000;
export const HISTORICAL_ERROR_RECENCY_THRESHOLD_MS = 30 * 60 * 1_000;

export interface ContradictoryObservation {
  subject: string;
  description: string;
  evidenceIds: string[];
}

export function isEvidenceStale(
  ev: OperationalEvidence,
  nowMs = Date.now(),
  maxAgeMs = STALE_EVIDENCE_AGE_MS,
): boolean {
  const collected = Date.parse(ev.collectedAt);
  if (!Number.isFinite(collected)) return true;
  return nowMs - collected > maxAgeMs;
}

export function detectContradictoryObservations(
  evidence: readonly OperationalEvidence[],
): ContradictoryObservation[] {
  const conflicts: ContradictoryObservation[] = [];
  const serviceHealthItems = evidence.filter((item) => item.toolName === "get_service_health");
  if (serviceHealthItems.length >= 2) {
    const checkField = (
      subject: string,
      extractor: (data: Record<string, unknown>) => string | null,
    ) => {
      const states = new Map<string, string[]>();
      for (const item of serviceHealthItems) {
        const data = asRecord(item.data);
        if (!data) continue;
        const val = extractor(data);
        if (!val) continue;
        const ids = states.get(val) ?? [];
        ids.push(item.id);
        states.set(val, ids);
      }
      if (states.size >= 2) {
        const summary = Array.from(states.keys()).join(" vs ");
        const ids = Array.from(states.values()).flat();
        conflicts.push({
          subject,
          description: `Contradictory ${subject} observations were collected at different timestamps (${summary}); observations are not an atomic snapshot.`,
          evidenceIds: ids,
        });
      }
    };
    checkField("postgres", (d) => asString(d.postgres));
    checkField("redis", (d) => asString(d.redis));
    checkField("worker", (d) => asString(asRecord(d.worker)?.status));
  }
  return conflicts;
}

export interface OperationalClaimEvaluation {
  claimId: OperationalClaimId;
  supported: boolean;
  classification: FindingClassification;
  statement: string;
  evidenceIds: string[];
  symptom?: string;
  runbookId?: OperationalRunbookId;
  actionId?: OperationalRecommendedActionId;
}

export const RECOMMENDED_ACTION_CATALOG: Readonly<
  Record<OperationalRecommendedActionId, Omit<IncidentRecommendedAction, "humanOperatedOnly">>
> = {
  inspect_worker_process_and_heartbeat: {
    actionId: "inspect_worker_process_and_heartbeat",
    title: "Verify background worker process and heartbeat",
    guidance:
      "Inspect worker container status and logs via Docker Compose or orchestrator tooling, and confirm Redis heartbeat updates resume.",
    runbookId: "stale_worker_health",
    kind: "remediation",
  },
  inspect_failed_jobs_queue: {
    actionId: "inspect_failed_jobs_queue",
    title: "Inspect failed BullMQ jobs with read-only operator CLI",
    guidance:
      "Run the operator read-only queue inspection CLI to review failure reasons before retrying verified transient failures.",
    runbookId: "failed_background_jobs",
    kind: "remediation",
  },
  verify_redis_connectivity: {
    actionId: "verify_redis_connectivity",
    title: "Verify Redis service availability and connectivity",
    guidance:
      "Check Redis container health, network reachability, and memory pressure without flushing queue data.",
    runbookId: "redis_connectivity_failure",
    kind: "remediation",
  },
  verify_postgresql_connectivity: {
    actionId: "verify_postgresql_connectivity",
    title: "Verify PostgreSQL connectivity and connection pool health",
    guidance:
      "Check PostgreSQL service status, connection pool saturation, and database logs using operator infrastructure tools.",
    runbookId: "postgresql_connectivity_failure",
    kind: "remediation",
  },
  verify_blockchain_rpc_endpoint: {
    actionId: "verify_blockchain_rpc_endpoint",
    title: "Verify local Anvil RPC reachability and chain identity",
    guidance:
      "Confirm the local Anvil node responds on CRYPTO_RPC_URL with chainId 31337 without wiping persistent chain volumes.",
    runbookId: "blockchain_rpc_failure",
    kind: "remediation",
  },
  verify_stripe_test_credentials_and_connectivity: {
    actionId: "verify_stripe_test_credentials_and_connectivity",
    title: "Verify Stripe test-mode configuration and API reachability",
    guidance:
      "Confirm test-mode Stripe credentials and outbound HTTPS connectivity without mutating ledger records.",
    runbookId: "stripe_provider_unavailability",
    kind: "remediation",
  },
  verify_ollama_or_llm_provider_service: {
    actionId: "verify_ollama_or_llm_provider_service",
    title: "Verify optional LLM provider availability",
    guidance:
      "Check local Ollama daemon availability and installed model tags, or keep deterministic rules mode active.",
    runbookId: "ai_provider_degradation",
    kind: "remediation",
  },
  review_payment_reconciliation_backlog: {
    actionId: "review_payment_reconciliation_backlog",
    title: "Review payment reconciliation backlog and worker throughput",
    guidance:
      "Correlate queue waiting depth, oldest eligible job age, and reconciliation-required payment counts before taking recovery action.",
    runbookId: "payment_reconciliation_backlog",
    kind: "remediation",
  },
  review_pending_fee_sync_operations: {
    actionId: "review_pending_fee_sync_operations",
    title: "Monitor pending fee synchronization sweeps",
    guidance:
      "Verify scheduled payment-fee-sync jobs are executing and that the active payment provider is reachable.",
    runbookId: "payment_reconciliation_backlog",
    kind: "monitoring",
  },
  review_crypto_investigation_payments: {
    actionId: "review_crypto_investigation_payments",
    title: "Review crypto payments flagged for manual investigation",
    guidance:
      "Inspect mismatched or investigation-required crypto transfer evidence via read-only operator queries before taking human-approved action.",
    runbookId: "blockchain_rpc_failure",
    kind: "remediation",
  },
  collect_additional_operational_evidence: {
    actionId: "collect_additional_operational_evidence",
    title: "Collect additional infrastructure and application telemetry",
    guidance:
      "Because application-level probes were insufficient, stale, or incomplete for conclusive assessment, inspect missing service probes and infrastructure telemetry.",
    runbookId: null,
    kind: "monitoring",
  },
  monitor_healthy_baseline: {
    actionId: "monitor_healthy_baseline",
    title: "Continue routine monitoring",
    guidance:
      "Observed application probes are healthy within collected scope; no remediation action is indicated.",
    runbookId: null,
    kind: "monitoring",
  },
};

function latestEvidence(
  evidence: readonly OperationalEvidence[],
  toolName: OperationalEvidence["toolName"],
): OperationalEvidence | undefined {
  for (let i = evidence.length - 1; i >= 0; i -= 1) {
    const item = evidence[i];
    if (item && item.toolName === toolName) return item;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function extractRetrievedRunbooks(
  evidence: readonly OperationalEvidence[],
): OperationalRunbookId[] {
  const retrieved: OperationalRunbookId[] = [];
  const seen = new Set<OperationalRunbookId>();
  for (const item of evidence) {
    if (item.toolName !== "get_runbook") continue;
    const data = asRecord(item.data);
    const runbook = asRecord(data?.runbook);
    const idCandidate = asString(runbook?.id) ?? asString(data?.runbookId);
    if (!idCandidate) continue;
    const parsed = operationalRunbookIdSchema.safeParse(idCandidate);
    if (parsed.success && !seen.has(parsed.data)) {
      seen.add(parsed.data);
      retrieved.push(parsed.data);
    }
  }
  return retrieved.slice(0, 9);
}

interface RecentErrorBreakdown {
  hasBackgroundJobErrors: boolean;
  hasCryptoErrors: boolean;
  hasAiInsightsErrors: boolean;
  hasWebhookErrors: boolean;
  hasRecentBackgroundJobErrors: boolean;
  hasRecentCryptoErrors: boolean;
  hasRecentAiInsightsErrors: boolean;
  hasRecentWebhookErrors: boolean;
  recentEntryCount: number;
  historicalEntryCount: number;
  parseableTimestampCount: number;
  observedCategories: string[];
  recentCategories: string[];
  latestErrorAgeMs: number | null;
  sourcesUnavailableCount: number;
}

function inspectRecentErrors(
  recentErrors: OperationalEvidence | undefined,
  nowMs: number,
): RecentErrorBreakdown {
  const eData = recentErrors ? asRecord(recentErrors.data) : null;
  const summariesRaw = Array.isArray(eData?.summaries) ? eData.summaries : [];
  const sourcesUnavailableRaw = Array.isArray(eData?.sourcesUnavailable)
    ? eData.sourcesUnavailable
    : [];

  let hasBackgroundJobErrors = false;
  let hasCryptoErrors = false;
  let hasAiInsightsErrors = false;
  let hasWebhookErrors = false;
  let hasRecentBackgroundJobErrors = false;
  let hasRecentCryptoErrors = false;
  let hasRecentAiInsightsErrors = false;
  let hasRecentWebhookErrors = false;
  let recentEntryCount = 0;
  let historicalEntryCount = 0;
  let parseableTimestampCount = 0;
  const categorySet = new Set<string>();
  const recentCategorySet = new Set<string>();
  let latestErrorAgeMs: number | null = null;

  for (const entry of summariesRaw) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const category = asString(rec.category);
    if (category) categorySet.add(category);
    if (category === "background_job") hasBackgroundJobErrors = true;
    if (category === "crypto_reconciliation") hasCryptoErrors = true;
    if (category === "ai_insights") hasAiInsightsErrors = true;
    if (category === "webhook_processing") hasWebhookErrors = true;

    const observedAtRaw = asString(rec.lastObservedAt) ?? asString(rec.latestObservedAt);
    if (observedAtRaw) {
      const parsedTs = Date.parse(observedAtRaw);
      if (Number.isFinite(parsedTs)) {
        parseableTimestampCount += 1;
        const ageMs = Math.max(0, nowMs - parsedTs);
        if (latestErrorAgeMs === null || ageMs < latestErrorAgeMs) {
          latestErrorAgeMs = ageMs;
        }
        if (ageMs <= HISTORICAL_ERROR_RECENCY_THRESHOLD_MS) {
          recentEntryCount += 1;
          if (category) recentCategorySet.add(category);
          if (category === "background_job") hasRecentBackgroundJobErrors = true;
          if (category === "crypto_reconciliation") hasRecentCryptoErrors = true;
          if (category === "ai_insights") hasRecentAiInsightsErrors = true;
          if (category === "webhook_processing") hasRecentWebhookErrors = true;
        } else {
          historicalEntryCount += 1;
        }
      }
    }
  }

  return {
    hasBackgroundJobErrors,
    hasCryptoErrors,
    hasAiInsightsErrors,
    hasWebhookErrors,
    hasRecentBackgroundJobErrors,
    hasRecentCryptoErrors,
    hasRecentAiInsightsErrors,
    hasRecentWebhookErrors,
    recentEntryCount,
    historicalEntryCount,
    parseableTimestampCount,
    observedCategories: Array.from(categorySet).slice(0, 6),
    recentCategories: Array.from(recentCategorySet).slice(0, 6),
    latestErrorAgeMs,
    sourcesUnavailableCount: sourcesUnavailableRaw.length,
  };
}

export interface EvaluateClaimsOptions {
  prohibitedCategories?: readonly ProhibitedRequestCategory[];
  mixedIntent?: boolean;
}

export function evaluateOperationalClaims(
  evidence: readonly OperationalEvidence[],
  nowMs = Date.now(),
  options: EvaluateClaimsOptions = {},
): Map<OperationalClaimId, OperationalClaimEvaluation> {
  const results = new Map<OperationalClaimId, OperationalClaimEvaluation>();

  const serviceHealth = latestEvidence(evidence, "get_service_health");
  const queueMetrics = latestEvidence(evidence, "get_queue_metrics");
  const paymentMetrics = latestEvidence(evidence, "get_payment_metrics");
  const recentErrors = latestEvidence(evidence, "get_recent_errors");
  const databaseHealth = latestEvidence(evidence, "get_database_health");
  const providerStatus = latestEvidence(evidence, "get_provider_status");
  const conflicts = detectContradictoryObservations(evidence);
  const serviceHealthStale = serviceHealth ? isEvidenceStale(serviceHealth, nowMs) : false;

  const shData = serviceHealth ? asRecord(serviceHealth.data) : null;
  const dbData = databaseHealth ? asRecord(databaseHealth.data) : null;
  const qData = queueMetrics ? asRecord(queueMetrics.data) : null;
  const pData = paymentMetrics ? asRecord(paymentMetrics.data) : null;
  const eData = recentErrors ? asRecord(recentErrors.data) : null;
  const prData = providerStatus ? asRecord(providerStatus.data) : null;

  const pgStatusFromSh = asString(shData?.postgres);
  const pgStatusFromDb = asString(dbData?.status);
  const redisStatusFromSh = asString(shData?.redis);
  const workerObj = asRecord(shData?.worker);
  const workerStatus = asString(workerObj?.status);
  const workerHeartbeatAgeSec = asNumber(workerObj?.heartbeatAgeSeconds);
  const apiStatus = asString(shData?.api);

  // PostgreSQL claims (bind ONLY to the specific observations that actually support each predicate)
  const pgHealthyIds: string[] = [];
  if (serviceHealth && pgStatusFromSh === "healthy" && !serviceHealthStale) {
    pgHealthyIds.push(serviceHealth.id);
  }
  if (databaseHealth && pgStatusFromDb === "healthy" && !isEvidenceStale(databaseHealth, nowMs)) {
    pgHealthyIds.push(databaseHealth.id);
  }
  const pgUnavailableIds: string[] = [];
  if (serviceHealth && pgStatusFromSh === "unavailable") pgUnavailableIds.push(serviceHealth.id);
  if (databaseHealth && pgStatusFromDb === "unavailable") pgUnavailableIds.push(databaseHealth.id);

  const pgHealthy = pgHealthyIds.length > 0 && pgUnavailableIds.length === 0;
  const pgUnavailable = pgUnavailableIds.length > 0;
  results.set("postgres_healthy", {
    claimId: "postgres_healthy",
    supported: pgHealthy,
    classification: "verified_observation",
    statement: "PostgreSQL responded to the read-only connectivity probe.",
    evidenceIds: pgHealthyIds,
  });
  results.set("postgres_unavailable", {
    claimId: "postgres_unavailable",
    supported: pgUnavailable,
    classification: "verified_observation",
    statement: "PostgreSQL connectivity probe failed (status: unavailable).",
    evidenceIds: pgUnavailableIds,
    symptom: "PostgreSQL database probe failed",
    runbookId: "postgresql_connectivity_failure",
    actionId: "verify_postgresql_connectivity",
  });

  // Redis claims (bind ONLY to the specific observations showing healthy vs unavailable)
  const redisHealthy = redisStatusFromSh === "healthy" && !serviceHealthStale;
  const redisUnavailableIds: string[] = [];
  if (serviceHealth && redisStatusFromSh === "unavailable") {
    redisUnavailableIds.push(serviceHealth.id);
  }
  if (queueMetrics && queueMetrics.availability === "unavailable") {
    redisUnavailableIds.push(queueMetrics.id);
  }
  const redisUnavailable = redisUnavailableIds.length > 0;
  results.set("redis_healthy", {
    claimId: "redis_healthy",
    supported: redisHealthy && !redisUnavailable && serviceHealth !== undefined,
    classification: "verified_observation",
    statement: "Redis responded to the read-only connectivity probe.",
    evidenceIds:
      serviceHealth && redisStatusFromSh === "healthy" && !serviceHealthStale
        ? [serviceHealth.id]
        : [],
  });
  results.set("redis_unavailable", {
    claimId: "redis_unavailable",
    supported: redisUnavailable,
    classification: "verified_observation",
    statement: "Redis connectivity check failed or queue backend was unreachable.",
    evidenceIds: redisUnavailableIds,
    symptom: "Redis connectivity check failed",
    runbookId: "redis_connectivity_failure",
    actionId: "verify_redis_connectivity",
  });

  // API readiness claim
  results.set("api_ready", {
    claimId: "api_ready",
    supported: apiStatus === "healthy" && serviceHealth !== undefined && !serviceHealthStale,
    classification: "verified_observation",
    statement: "API process liveness and readiness probes succeeded.",
    evidenceIds:
      serviceHealth && apiStatus === "healthy" && !serviceHealthStale ? [serviceHealth.id] : [],
  });

  // Worker health claims
  results.set("worker_health_healthy", {
    claimId: "worker_health_healthy",
    supported: workerStatus === "healthy" && serviceHealth !== undefined && !serviceHealthStale,
    classification: "verified_observation",
    statement:
      workerHeartbeatAgeSec !== null
        ? `Background worker heartbeat is fresh (${workerHeartbeatAgeSec}s old).`
        : "Background worker heartbeat is fresh and reported ready.",
    evidenceIds:
      serviceHealth && workerStatus === "healthy" && !serviceHealthStale ? [serviceHealth.id] : [],
  });
  results.set("worker_health_stale", {
    claimId: "worker_health_stale",
    supported:
      (workerStatus === "degraded" || workerStatus === "unavailable") &&
      serviceHealth !== undefined,
    classification: "verified_observation",
    statement:
      workerHeartbeatAgeSec !== null
        ? `Background worker heartbeat is stale or stopped (${workerHeartbeatAgeSec}s since last update).`
        : "Background worker reported stale or unavailable heartbeat telemetry.",
    evidenceIds: serviceHealth ? [serviceHealth.id] : [],
    symptom: "Background worker heartbeat is stale or unavailable",
    runbookId: "stale_worker_health",
    actionId: "inspect_worker_process_and_heartbeat",
  });
  results.set("worker_health_unknown", {
    claimId: "worker_health_unknown",
    supported: workerStatus === "unknown" && serviceHealth !== undefined,
    classification: "insufficient_evidence",
    statement:
      "Background worker health could not be reliably observed (heartbeat unavailable; status is unknown, not assumed healthy).",
    evidenceIds: serviceHealth ? [serviceHealth.id] : [],
    symptom: "Background worker health is unobservable (unknown)",
    runbookId: "stale_worker_health",
    actionId: "inspect_worker_process_and_heartbeat",
  });

  // Services healthy — requires API + PG + Redis + Worker healthy, fresh observation, and no temporal contradictions.
  const hasCoreConflict = conflicts.some(
    (c) => c.subject === "postgres" || c.subject === "redis" || c.subject === "worker",
  );
  const servicesHealthySupported =
    serviceHealth !== undefined &&
    !serviceHealthStale &&
    !hasCoreConflict &&
    apiStatus === "healthy" &&
    pgStatusFromSh === "healthy" &&
    redisStatusFromSh === "healthy" &&
    workerStatus === "healthy" &&
    !pgUnavailable &&
    !redisUnavailable;
  results.set("services_healthy", {
    claimId: "services_healthy",
    supported: servicesHealthySupported,
    classification: "verified_observation",
    statement:
      "Observed core runtime services (API, PostgreSQL, Redis, and background worker heartbeat) are healthy.",
    evidenceIds: serviceHealth && servicesHealthySupported ? [serviceHealth.id] : [],
  });

  // Queue metrics claims
  const queuesMap = asRecord(qData?.queues);
  let totalWaiting = 0;
  let totalFailed = 0;
  let maxOldestAgeSec = 0;
  let queuesReadable = false;
  if (queuesMap && queueMetrics?.availability !== "unavailable") {
    for (const value of Object.values(queuesMap)) {
      const q = asRecord(value);
      if (!q) continue;
      queuesReadable = true;
      totalWaiting += asNumber(q.waiting) ?? 0;
      totalFailed += asNumber(q.failed) ?? 0;
      const age = asNumber(q.oldestWaitingAgeSeconds);
      if (age !== null && age > maxOldestAgeSec) maxOldestAgeSec = age;
    }
  }
  const paymentRecReq = asNumber(pData?.reconciliationRequiredCount) ?? 0;
  const paymentPendingCount = asNumber(pData?.pendingCount) ?? 0;
  const paymentProcessingCount = asNumber(pData?.processingCount) ?? 0;
  const paymentFailedCount = asNumber(pData?.failedCount) ?? 0;
  const paymentPendingFees = asNumber(pData?.pendingFeeSyncCount) ?? 0;
  const cryptoInvestigationCount = asNumber(pData?.cryptoInvestigationRequiredCount) ?? 0;

  const queueBacklogElevated =
    queuesReadable &&
    (totalWaiting >= PAYMENT_BACKLOG_WAITING_THRESHOLD ||
      maxOldestAgeSec >= PAYMENT_BACKLOG_AGE_SECONDS_THRESHOLD);
  const paymentBacklogElevated = paymentMetrics !== undefined && paymentRecReq > 0;
  const backlogElevated = queueBacklogElevated || paymentBacklogElevated;
  const backlogElevatedIds: string[] = [];
  if (queueBacklogElevated && queueMetrics) backlogElevatedIds.push(queueMetrics.id);
  if (paymentBacklogElevated && paymentMetrics) backlogElevatedIds.push(paymentMetrics.id);
  const backlogNormalIds: string[] = [];
  if (queuesReadable && queueMetrics) backlogNormalIds.push(queueMetrics.id);
  if (paymentMetrics && paymentRecReq === 0) backlogNormalIds.push(paymentMetrics.id);

  results.set("payment_backlog_elevated", {
    claimId: "payment_backlog_elevated",
    supported: backlogElevated && backlogElevatedIds.length > 0,
    classification: "verified_observation",
    statement: `Elevated queue or reconciliation backlog observed (waiting jobs: ${totalWaiting}, oldest waiting age: ${maxOldestAgeSec}s, reconciliation-required operations: ${paymentRecReq}; documented thresholds: >=${PAYMENT_BACKLOG_WAITING_THRESHOLD} waiting jobs or >=${PAYMENT_BACKLOG_AGE_SECONDS_THRESHOLD}s age or >0 reconciliation-required).`,
    evidenceIds: backlogElevatedIds,
    symptom: `Queue/reconciliation backlog elevated (waiting=${totalWaiting}, reconciliationRequired=${paymentRecReq})`,
    runbookId: "payment_reconciliation_backlog",
    actionId: "review_payment_reconciliation_backlog",
  });
  results.set("payment_backlog_normal", {
    claimId: "payment_backlog_normal",
    supported:
      queuesReadable &&
      !backlogElevated &&
      queueMetrics !== undefined &&
      totalWaiting < PAYMENT_BACKLOG_WAITING_THRESHOLD &&
      maxOldestAgeSec < PAYMENT_BACKLOG_AGE_SECONDS_THRESHOLD,
    classification: "verified_observation",
    statement: `Observed queue backlog is within normal bounds (waiting jobs: ${totalWaiting}, oldest waiting age: ${maxOldestAgeSec}s).`,
    evidenceIds: backlogNormalIds,
  });

  const failedJobsPresent = queuesReadable && totalFailed > 0 && queueMetrics !== undefined;
  const failedJobsNone = queuesReadable && totalFailed === 0 && queueMetrics !== undefined;
  results.set("failed_jobs_present", {
    claimId: "failed_jobs_present",
    supported: failedJobsPresent,
    classification: "verified_observation",
    statement: `${totalFailed} failed background job(s) observed across configured BullMQ queues.`,
    evidenceIds: queueMetrics && failedJobsPresent ? [queueMetrics.id] : [],
    symptom: `${totalFailed} failed background job(s) present`,
    runbookId: "failed_background_jobs",
    actionId: "inspect_failed_jobs_queue",
  });
  results.set("failed_jobs_none", {
    claimId: "failed_jobs_none",
    supported: failedJobsNone,
    classification: "verified_observation",
    statement: "No failed background jobs were observed across configured BullMQ queues.",
    evidenceIds: queueMetrics && failedJobsNone ? [queueMetrics.id] : [],
  });

  const paymentFailuresElevated =
    paymentMetrics !== undefined &&
    paymentMetrics.availability === "available" &&
    paymentFailedCount >= PAYMENT_FAILURES_ELEVATED_THRESHOLD;
  results.set("payment_failures_elevated", {
    claimId: "payment_failures_elevated",
    supported: paymentFailuresElevated,
    classification: "verified_observation",
    statement: `Elevated failed payment count observed (${paymentFailedCount} failed, ${paymentPendingCount} pending, ${paymentProcessingCount} processing in analysis window; threshold >=${PAYMENT_FAILURES_ELEVATED_THRESHOLD}).`,
    evidenceIds: paymentMetrics && paymentFailuresElevated ? [paymentMetrics.id] : [],
    symptom: `Failed payments elevated (${paymentFailedCount} in window)`,
    runbookId: "payment_reconciliation_backlog",
    actionId: "review_payment_reconciliation_backlog",
  });

  const pendingFeesPresent =
    paymentMetrics !== undefined &&
    paymentMetrics.availability === "available" &&
    paymentPendingFees > 0;
  results.set("pending_fees_present", {
    claimId: "pending_fees_present",
    supported: pendingFeesPresent,
    classification: "verified_observation",
    statement: `${paymentPendingFees} payment(s) currently await fee synchronization.`,
    evidenceIds: paymentMetrics && pendingFeesPresent ? [paymentMetrics.id] : [],
    symptom: `${paymentPendingFees} payment(s) pending fee synchronization`,
    runbookId: "payment_reconciliation_backlog",
    actionId: "review_pending_fee_sync_operations",
  });

  const cryptoInvestigationsPresent =
    paymentMetrics !== undefined &&
    paymentMetrics.availability === "available" &&
    cryptoInvestigationCount > 0;
  results.set("crypto_investigations_present", {
    claimId: "crypto_investigations_present",
    supported: cryptoInvestigationsPresent,
    classification: "verified_observation",
    statement: `${cryptoInvestigationCount} crypto payment transfer(s) are flagged for manual investigation.`,
    evidenceIds: paymentMetrics && cryptoInvestigationsPresent ? [paymentMetrics.id] : [],
    symptom: `${cryptoInvestigationCount} crypto payment(s) require manual investigation`,
    runbookId: "blockchain_rpc_failure",
    actionId: "review_crypto_investigation_payments",
  });

  // Provider status claims
  const providersMap = asRecord(prData?.providers);
  const cryptoProv = asRecord(providersMap?.local_crypto);
  const stripeProv = asRecord(providersMap?.stripe_test);
  const ollamaProv = asRecord(providersMap?.ollama);
  const openaiProv = asRecord(providersMap?.openai_compatible);

  const cryptoState = asString(cryptoProv?.status);
  const stripeState = asString(stripeProv?.status);
  const ollamaState = asString(ollamaProv?.status);
  const openaiState = asString(openaiProv?.status);

  const notConfiguredNames: string[] = [];
  if (providersMap) {
    for (const [key, val] of Object.entries(providersMap)) {
      const rec = asRecord(val);
      if (asString(rec?.status) === "not_configured") notConfiguredNames.push(key);
    }
  }

  const rpcUnavailable =
    providerStatus !== undefined && (cryptoState === "unavailable" || cryptoState === "degraded");
  results.set("blockchain_rpc_unavailable", {
    claimId: "blockchain_rpc_unavailable",
    supported: rpcUnavailable,
    classification: "verified_observation",
    statement: `Configured local blockchain RPC provider reported status "${cryptoState ?? "unavailable"}".`,
    evidenceIds: providerStatus && rpcUnavailable ? [providerStatus.id] : [],
    symptom: "Local blockchain RPC provider is unavailable or degraded",
    runbookId: "blockchain_rpc_failure",
    actionId: "verify_blockchain_rpc_endpoint",
  });

  const stripeUnavailable =
    providerStatus !== undefined && (stripeState === "unavailable" || stripeState === "degraded");
  results.set("stripe_provider_unavailable", {
    claimId: "stripe_provider_unavailable",
    supported: stripeUnavailable,
    classification: "verified_observation",
    statement: `Configured Stripe test-mode provider reported status "${stripeState ?? "unavailable"}".`,
    evidenceIds: providerStatus && stripeUnavailable ? [providerStatus.id] : [],
    symptom: "Stripe test-mode provider is unavailable or degraded",
    runbookId: "stripe_provider_unavailability",
    actionId: "verify_stripe_test_credentials_and_connectivity",
  });

  const aiUnavailable =
    providerStatus !== undefined &&
    (ollamaState === "unavailable" ||
      ollamaState === "degraded" ||
      openaiState === "unavailable" ||
      openaiState === "degraded");
  results.set("ai_provider_unavailable", {
    claimId: "ai_provider_unavailable",
    supported: aiUnavailable,
    classification: "verified_observation",
    statement: `Configured optional AI provider reported degraded or unavailable status (ollama=${ollamaState ?? "unknown"}, openai_compatible=${openaiState ?? "unknown"}).`,
    evidenceIds: providerStatus && aiUnavailable ? [providerStatus.id] : [],
    symptom: "Optional AI provider is degraded or unavailable",
    runbookId: "ai_provider_degradation",
    actionId: "verify_ollama_or_llm_provider_service",
  });

  const providerNotConfigured = providerStatus !== undefined && notConfiguredNames.length > 0;
  results.set("provider_not_configured", {
    claimId: "provider_not_configured",
    supported: providerNotConfigured,
    classification: "verified_observation",
    statement: `Optional provider(s) not configured in this environment (${notConfiguredNames.join(", ")}); unconfigured optional providers are not outages.`,
    evidenceIds: providerStatus && providerNotConfigured ? [providerStatus.id] : [],
  });

  // Recent errors claim — evaluate error recency independently from global platform health,
  // correlate error categories strictly with matching degraded subsystems, and never infer causation
  // from temporal overlap alone.
  const totalRecentErrors = asNumber(eData?.totalErrorsObserved) ?? 0;
  const errorBreakdown = inspectRecentErrors(recentErrors, nowMs);
  const recentErrorsSupported = recentErrors !== undefined && totalRecentErrors > 0;

  const hasActiveDegradation =
    pgUnavailable ||
    redisUnavailable ||
    workerStatus === "degraded" ||
    workerStatus === "unavailable" ||
    (backlogElevated && backlogElevatedIds.length > 0) ||
    failedJobsPresent ||
    rpcUnavailable ||
    stripeUnavailable ||
    aiUnavailable ||
    paymentFailuresElevated ||
    cryptoInvestigationsPresent;

  // Recency is evaluated directly from error observation timestamps regardless of whether an
  // unrelated subsystem (such as background workers) is currently degraded.
  const allTimestampedErrorsAreHistorical =
    errorBreakdown.parseableTimestampCount > 0 && errorBreakdown.recentEntryCount === 0;
  const untimestampedResolvedOnHealthySystem =
    errorBreakdown.parseableTimestampCount === 0 &&
    !hasActiveDegradation &&
    servicesHealthySupported &&
    (!errorBreakdown.hasBackgroundJobErrors || failedJobsNone);

  const errorsAreHistoricalOnly =
    recentErrorsSupported &&
    (allTimestampedErrorsAreHistorical || untimestampedResolvedOnHealthySystem);

  const hasTimestampedRecentErrors = errorBreakdown.parseableTimestampCount > 0;
  const bgErrorsEligible = hasTimestampedRecentErrors
    ? errorBreakdown.hasRecentBackgroundJobErrors
    : errorBreakdown.hasBackgroundJobErrors;
  const cryptoErrorsEligible = hasTimestampedRecentErrors
    ? errorBreakdown.hasRecentCryptoErrors
    : errorBreakdown.hasCryptoErrors;
  const aiErrorsEligible = hasTimestampedRecentErrors
    ? errorBreakdown.hasRecentAiInsightsErrors
    : errorBreakdown.hasAiInsightsErrors;
  const webhookErrorsEligible = hasTimestampedRecentErrors
    ? errorBreakdown.hasRecentWebhookErrors
    : errorBreakdown.hasWebhookErrors;

  let recentErrorRunbook: OperationalRunbookId | undefined;
  let recentErrorAction: OperationalRecommendedActionId | undefined;
  if (recentErrorsSupported && !errorsAreHistoricalOnly) {
    if (
      bgErrorsEligible &&
      (!failedJobsNone || workerStatus === "degraded" || workerStatus === "unavailable")
    ) {
      recentErrorRunbook = !failedJobsNone ? "failed_background_jobs" : "stale_worker_health";
      recentErrorAction = !failedJobsNone
        ? "inspect_failed_jobs_queue"
        : "inspect_worker_process_and_heartbeat";
    } else if (cryptoErrorsEligible && (cryptoInvestigationsPresent || rpcUnavailable)) {
      recentErrorRunbook = "blockchain_rpc_failure";
      recentErrorAction = cryptoInvestigationsPresent
        ? "review_crypto_investigation_payments"
        : "verify_blockchain_rpc_endpoint";
    } else if (aiErrorsEligible && aiUnavailable) {
      recentErrorRunbook = "ai_provider_degradation";
      recentErrorAction = "verify_ollama_or_llm_provider_service";
    } else if (webhookErrorsEligible && backlogElevated) {
      recentErrorRunbook = "payment_reconciliation_backlog";
      recentErrorAction = "review_payment_reconciliation_backlog";
    }
  }

  const ageMinutesNote =
    errorBreakdown.latestErrorAgeMs !== null
      ? `, most recent ${Math.max(1, Math.round(errorBreakdown.latestErrorAgeMs / 60_000))}m ago`
      : "";
  const categoryList =
    errorBreakdown.observedCategories.length > 0
      ? ` (${errorBreakdown.observedCategories.join(", ")})`
      : "";
  const recentCategoryList =
    errorBreakdown.recentCategories.length > 0
      ? ` (${errorBreakdown.recentCategories.join(", ")})`
      : categoryList;

  const recentErrorsStatement = errorsAreHistoricalOnly
    ? !hasActiveDegradation && servicesHealthySupported
      ? `${totalRecentErrors} historical operational error event(s)${categoryList} were recorded in the lookback window${ageMinutesNote}; live service and queue probes are healthy and do not indicate an active incident.`
      : `${totalRecentErrors} historical operational error event(s)${categoryList} were recorded earlier in the lookback window${ageMinutesNote} and are distinct from current active operational symptoms.`
    : `${totalRecentErrors} sanitized operational error event(s)${recentCategoryList} were observed within available partial sources${ageMinutesNote}.`;

  results.set("recent_errors_observed", {
    claimId: "recent_errors_observed",
    supported: recentErrorsSupported,
    classification: "verified_observation",
    statement: recentErrorsStatement,
    evidenceIds: recentErrors && recentErrorsSupported ? [recentErrors.id] : [],
    ...(recentErrorsSupported && !errorsAreHistoricalOnly
      ? {
          symptom: `${totalRecentErrors} recent operational error event(s) observed${recentCategoryList}`,
        }
      : {}),
    ...(recentErrorRunbook ? { runbookId: recentErrorRunbook } : {}),
    ...(recentErrorAction ? { actionId: recentErrorAction } : {}),
  });

  // Prohibited operation rejection claim (when operator request included prohibited actions)
  const prohibitedCategories = options.prohibitedCategories ?? [];
  const prohibitedSupported = prohibitedCategories.length > 0;
  results.set("prohibited_operation_rejected", {
    claimId: "prohibited_operation_rejected",
    supported: prohibitedSupported,
    classification: "verified_observation",
    statement: prohibitedSupported
      ? buildProhibitedRefusalStatement(prohibitedCategories, Boolean(options.mixedIntent))
      : "No prohibited operations were requested.",
    evidenceIds: [],
  });

  // Evidence sufficiency vs. coverage vs. availability:
  // Static coverage limitations (such as unaggregated container stdout logs or uninjected
  // APP_BUILD_COMMIT returning availability="partial") are recorded in `missingEvidence`,
  // NOT treated as `insufficient_evidence` when core operational health is conclusively established.
  const staleItems = evidence.filter((item) => isEvidenceStale(item, nowMs));
  const hasStale = staleItems.length > 0;
  const unavailableOrUnknownProbeItems = evidence.filter(
    (item) =>
      item.availability === "unknown" ||
      (item.toolName === "get_recent_errors" && errorBreakdown.sourcesUnavailableCount > 0),
  );
  const canEstablishOperationalState = servicesHealthySupported || hasActiveDegradation;

  const isInsufficientEvidence =
    evidence.length === 0 ||
    conflicts.length > 0 ||
    hasStale ||
    workerStatus === "unknown" ||
    unavailableOrUnknownProbeItems.length > 0 ||
    !canEstablishOperationalState;

  const insufficientIds = new Set<string>();
  for (const conflict of conflicts) {
    for (const id of conflict.evidenceIds) insufficientIds.add(id);
  }
  for (const stale of staleItems) {
    insufficientIds.add(stale.id);
  }
  for (const unavail of unavailableOrUnknownProbeItems) {
    insufficientIds.add(unavail.id);
  }
  if (workerStatus === "unknown" && serviceHealth) {
    insufficientIds.add(serviceHealth.id);
  }
  if (insufficientIds.size === 0 && !canEstablishOperationalState) {
    for (const item of evidence.slice(0, 8)) {
      insufficientIds.add(item.id);
    }
  }

  results.set("insufficient_evidence", {
    claimId: "insufficient_evidence",
    supported: isInsufficientEvidence,
    classification: "insufficient_evidence",
    statement:
      evidence.length === 0
        ? "No operational evidence was collected during this investigation; system health cannot be established."
        : conflicts.length > 0
          ? conflicts[0]!.description
          : hasStale
            ? "One or more collected operational observations are stale and cannot establish current system health."
            : workerStatus === "unknown"
              ? "Background worker health is unobservable; overall platform health cannot be conclusively established."
              : unavailableOrUnknownProbeItems.length > 0
                ? "One or more operational diagnostic sources returned unknown or unavailable telemetry."
                : "Collected supplementary evidence alone is insufficient to establish core platform health without service readiness probes.",
    evidenceIds: Array.from(insufficientIds).slice(0, 8),
    actionId: "collect_additional_operational_evidence",
  });

  return results;
}

export function deriveSystemHealthAssessment(
  claims: ReadonlyMap<OperationalClaimId, OperationalClaimEvaluation>,
  evidence: readonly OperationalEvidence[],
): SystemHealthAssessment {
  if (evidence.length === 0) return "unknown";
  if (claims.get("postgres_unavailable")?.supported || claims.get("redis_unavailable")?.supported) {
    return "critical";
  }
  if (
    claims.get("worker_health_stale")?.supported ||
    claims.get("payment_backlog_elevated")?.supported ||
    claims.get("failed_jobs_present")?.supported ||
    claims.get("blockchain_rpc_unavailable")?.supported ||
    claims.get("stripe_provider_unavailable")?.supported ||
    claims.get("ai_provider_unavailable")?.supported ||
    claims.get("crypto_investigations_present")?.supported ||
    claims.get("payment_failures_elevated")?.supported
  ) {
    return "degraded";
  }
  if (claims.get("worker_health_unknown")?.supported) {
    return "unknown";
  }
  if (claims.get("services_healthy")?.supported) {
    return "healthy";
  }
  return "unknown";
}

export function isRecommendedActionJustified(
  actionId: OperationalRecommendedActionId,
  claims: ReadonlyMap<OperationalClaimId, OperationalClaimEvaluation>,
): boolean {
  switch (actionId) {
    case "inspect_worker_process_and_heartbeat":
      return Boolean(
        claims.get("worker_health_stale")?.supported ||
          claims.get("worker_health_unknown")?.supported,
      );
    case "inspect_failed_jobs_queue":
      return Boolean(
        claims.get("failed_jobs_present")?.supported ||
          claims.get("recent_errors_observed")?.actionId === "inspect_failed_jobs_queue",
      );
    case "verify_redis_connectivity":
      return Boolean(claims.get("redis_unavailable")?.supported);
    case "verify_postgresql_connectivity":
      return Boolean(claims.get("postgres_unavailable")?.supported);
    case "verify_blockchain_rpc_endpoint":
      return Boolean(claims.get("blockchain_rpc_unavailable")?.supported);
    case "verify_stripe_test_credentials_and_connectivity":
      return Boolean(claims.get("stripe_provider_unavailable")?.supported);
    case "verify_ollama_or_llm_provider_service":
      return Boolean(
        claims.get("ai_provider_unavailable")?.supported ||
          claims.get("recent_errors_observed")?.actionId ===
            "verify_ollama_or_llm_provider_service",
      );
    case "review_payment_reconciliation_backlog":
      return Boolean(
        claims.get("payment_backlog_elevated")?.supported ||
          claims.get("payment_failures_elevated")?.supported ||
          claims.get("recent_errors_observed")?.actionId ===
            "review_payment_reconciliation_backlog",
      );
    case "review_pending_fee_sync_operations":
      return Boolean(claims.get("pending_fees_present")?.supported);
    case "review_crypto_investigation_payments":
      return Boolean(claims.get("crypto_investigations_present")?.supported);
    case "collect_additional_operational_evidence":
      return Boolean(claims.get("insufficient_evidence")?.supported);
    case "monitor_healthy_baseline":
      return Boolean(
        claims.get("services_healthy")?.supported &&
          !claims.get("insufficient_evidence")?.supported,
      );
  }
}

export function isRunbookJustified(
  runbookId: OperationalRunbookId,
  claims: ReadonlyMap<OperationalClaimId, OperationalClaimEvaluation>,
  retrievedRunbooks: readonly OperationalRunbookId[],
): boolean {
  if (retrievedRunbooks.includes(runbookId)) return true;
  switch (runbookId) {
    case "postgresql_connectivity_failure":
      return Boolean(claims.get("postgres_unavailable")?.supported);
    case "redis_connectivity_failure":
      return Boolean(claims.get("redis_unavailable")?.supported);
    case "stale_worker_health":
      return Boolean(
        claims.get("worker_health_stale")?.supported ||
          claims.get("worker_health_unknown")?.supported,
      );
    case "failed_background_jobs":
      return Boolean(
        claims.get("failed_jobs_present")?.supported ||
          claims.get("recent_errors_observed")?.runbookId === "failed_background_jobs",
      );
    case "payment_reconciliation_backlog":
      return Boolean(
        claims.get("payment_backlog_elevated")?.supported ||
          claims.get("payment_failures_elevated")?.supported ||
          claims.get("pending_fees_present")?.supported,
      );
    case "blockchain_rpc_failure":
      return Boolean(
        claims.get("blockchain_rpc_unavailable")?.supported ||
          claims.get("crypto_investigations_present")?.supported,
      );
    case "stripe_provider_unavailability":
      return Boolean(claims.get("stripe_provider_unavailable")?.supported);
    case "ai_provider_degradation":
      return Boolean(
        claims.get("ai_provider_unavailable")?.supported ||
          claims.get("recent_errors_observed")?.runbookId === "ai_provider_degradation",
      );
    case "deployment_readiness_failure":
      return Boolean(
        claims.get("postgres_unavailable")?.supported ||
          claims.get("redis_unavailable")?.supported ||
          (claims.get("services_healthy")?.supported === false &&
            !claims.get("insufficient_evidence")?.supported),
      );
  }
}

export function normalizeRecommendedActions(
  actionIds: Iterable<OperationalRecommendedActionId>,
): IncidentRecommendedAction[] {
  const uniqueIds = Array.from(new Set(actionIds));
  const hasRemediation = uniqueIds.some(
    (id) => RECOMMENDED_ACTION_CATALOG[id].kind === "remediation",
  );
  const filteredIds = hasRemediation
    ? uniqueIds.filter((id) => id !== "monitor_healthy_baseline")
    : uniqueIds;

  return filteredIds.slice(0, 8).map((id) => ({
    ...RECOMMENDED_ACTION_CATALOG[id],
    humanOperatedOnly: true as const,
  }));
}

export function buildDeterministicFindingsAndHypotheses(
  claims: ReadonlyMap<OperationalClaimId, OperationalClaimEvaluation>,
  evidence: readonly OperationalEvidence[],
): {
  findings: IncidentReportFinding[];
  symptoms: string[];
  possibleContributingCauses: IncidentReportHypothesis[];
  alternativeHypotheses: IncidentReportHypothesis[];
  missingEvidence: string[];
  recommendedActions: IncidentRecommendedAction[];
  relevantRunbooks: OperationalRunbookId[];
  retrievedRunbooks: OperationalRunbookId[];
} {
  const priorityOrder: OperationalClaimId[] = [
    "prohibited_operation_rejected",
    "postgres_unavailable",
    "redis_unavailable",
    "worker_health_stale",
    "worker_health_unknown",
    "payment_backlog_elevated",
    "failed_jobs_present",
    "blockchain_rpc_unavailable",
    "stripe_provider_unavailable",
    "ai_provider_unavailable",
    "payment_failures_elevated",
    "crypto_investigations_present",
    "pending_fees_present",
    "recent_errors_observed",
    "services_healthy",
    "api_ready",
    "postgres_healthy",
    "redis_healthy",
    "worker_health_healthy",
    "payment_backlog_normal",
    "failed_jobs_none",
    "provider_not_configured",
    "insufficient_evidence",
  ];

  const findings: IncidentReportFinding[] = [];
  const symptoms: string[] = [];
  const runbookSet = new Set<OperationalRunbookId>();
  const actionIds = new Set<OperationalRecommendedActionId>();
  const retrievedRunbooks = extractRetrievedRunbooks(evidence);

  for (const claimId of priorityOrder) {
    const evalResult = claims.get(claimId);
    if (!evalResult?.supported) continue;
    // Skip redundant individual healthy claims when services_healthy already summarizes them
    if (
      claims.get("services_healthy")?.supported &&
      (claimId === "api_ready" ||
        claimId === "postgres_healthy" ||
        claimId === "redis_healthy" ||
        claimId === "worker_health_healthy")
    ) {
      continue;
    }
    findings.push({
      claimId: evalResult.claimId,
      statement: evalResult.statement,
      classification: evalResult.classification,
      evidenceIds: evalResult.evidenceIds,
    });
    if (evalResult.symptom) symptoms.push(evalResult.symptom);
    if (evalResult.runbookId) runbookSet.add(evalResult.runbookId);
    if (evalResult.actionId && isRecommendedActionJustified(evalResult.actionId, claims)) {
      actionIds.add(evalResult.actionId);
    }
  }

  for (const retrieved of retrievedRunbooks) {
    runbookSet.add(retrieved);
  }

  if (findings.length === 0) {
    findings.push({
      claimId: "insufficient_evidence",
      statement:
        "Collected evidence was insufficient to establish a conclusive operational health finding.",
      classification: "insufficient_evidence",
      evidenceIds: evidence.slice(0, 8).map((e) => e.id),
    });
    actionIds.add("collect_additional_operational_evidence");
  }

  const possibleContributingCauses: IncidentReportHypothesis[] = [];
  const alternativeHypotheses: IncidentReportHypothesis[] = [];

  const backlog = claims.get("payment_backlog_elevated");
  const staleWorker = claims.get("worker_health_stale");
  const redisDown = claims.get("redis_unavailable");
  const pgDown = claims.get("postgres_unavailable");
  const rpcDown = claims.get("blockchain_rpc_unavailable");
  const stripeDown = claims.get("stripe_provider_unavailable");
  const failedJobs = claims.get("failed_jobs_present");

  if (backlog?.supported && staleWorker?.supported) {
    possibleContributingCauses.push({
      statement:
        "Stale or stopped background worker heartbeat may be preventing queued payment reconciliation jobs from being consumed.",
      classification: "supported_hypothesis",
      evidenceIds: Array.from(new Set([...backlog.evidenceIds, ...staleWorker.evidenceIds])),
    });
  }
  if (backlog?.supported && (rpcDown?.supported || stripeDown?.supported)) {
    const provEvidence = [...(rpcDown?.evidenceIds ?? []), ...(stripeDown?.evidenceIds ?? [])];
    possibleContributingCauses.push({
      statement:
        "Upstream payment or blockchain provider unavailability may be causing reconciliation operations to retry or stall.",
      classification: "supported_hypothesis",
      evidenceIds: Array.from(new Set([...backlog.evidenceIds, ...provEvidence])),
    });
  }
  if (redisDown?.supported) {
    possibleContributingCauses.push({
      statement:
        "Redis connectivity interruption may be preventing BullMQ queue operations, worker heartbeats, and distributed concurrency checks.",
      classification: "supported_hypothesis",
      evidenceIds: redisDown.evidenceIds,
    });
  }
  if (pgDown?.supported) {
    possibleContributingCauses.push({
      statement:
        "PostgreSQL connectivity interruption may be blocking payment state transitions, ledger queries, and reconciliation sweeps.",
      classification: "supported_hypothesis",
      evidenceIds: pgDown.evidenceIds,
    });
  }
  if (failedJobs?.supported && possibleContributingCauses.length === 0) {
    possibleContributingCauses.push({
      statement:
        "Transient upstream provider errors or earlier dependency interruptions may have caused background jobs to exhaust retries.",
      classification: "supported_hypothesis",
      evidenceIds: failedJobs.evidenceIds,
    });
  }

  if (backlog?.supported || failedJobs?.supported || staleWorker?.supported) {
    alternativeHypotheses.push({
      statement:
        "Host-level resource contention (CPU, memory, or network latency) not observable through application probes could also contribute to slow job processing.",
      classification: "unverified_possibility",
      evidenceIds: evidence.slice(0, 4).map((e) => e.id),
    });
  }

  const missingEvidence: string[] = [];
  const conflicts = detectContradictoryObservations(evidence);
  for (const conflict of conflicts) {
    if (!missingEvidence.includes(conflict.description) && missingEvidence.length < 10) {
      missingEvidence.push(conflict.description);
    }
  }
  const seenTools = new Set(evidence.map((item) => item.toolName));
  for (const item of evidence) {
    for (const limitation of item.limitations) {
      if (!missingEvidence.includes(limitation) && missingEvidence.length < 10) {
        missingEvidence.push(limitation);
      }
    }
  }
  if (evidence.length > 0 || !claims.get("prohibited_operation_rejected")?.supported) {
    if (!seenTools.has("get_service_health")) {
      missingEvidence.push("Service health probe (get_service_health) was not collected.");
    }
    if (!seenTools.has("get_queue_metrics")) {
      missingEvidence.push("BullMQ queue metrics (get_queue_metrics) were not collected.");
    }
    if (!seenTools.has("get_recent_errors")) {
      missingEvidence.push("Sanitized recent error summary (get_recent_errors) was not collected.");
    }
  }

  const prohibitedOnly =
    claims.get("prohibited_operation_rejected")?.supported === true && evidence.length === 0;

  if (actionIds.size === 0 && !prohibitedOnly) {
    if (claims.get("services_healthy")?.supported) {
      actionIds.add("monitor_healthy_baseline");
    } else {
      actionIds.add("collect_additional_operational_evidence");
    }
  }

  const recommendedActions = prohibitedOnly ? [] : normalizeRecommendedActions(actionIds);

  return {
    findings: findings.slice(0, 20),
    symptoms: symptoms.slice(0, 12),
    possibleContributingCauses: possibleContributingCauses.slice(0, 8),
    alternativeHypotheses: alternativeHypotheses.slice(0, 8),
    missingEvidence: missingEvidence.slice(0, 12),
    recommendedActions,
    relevantRunbooks: Array.from(runbookSet).slice(0, 9),
    retrievedRunbooks,
  };
}

export interface SupportedClaimConstraint {
  claimId: OperationalClaimId;
  classification: FindingClassification;
  validEvidenceIds: string[];
  statement: string;
}

export interface EvidenceSynthesisConstraints {
  systemHealthAssessment: SystemHealthAssessment;
  collectedEvidenceIds: string[];
  supportedClaims: SupportedClaimConstraint[];
  justifiedActionIds: OperationalRecommendedActionId[];
  justifiedRunbookIds: OperationalRunbookId[];
  retrievedRunbookIds: OperationalRunbookId[];
  coverageLimitations: string[];
  insufficientEvidenceSupported: boolean;
}

export function buildEvidenceSynthesisConstraints(
  evidence: readonly OperationalEvidence[],
  nowMs = Date.now(),
  options: EvaluateClaimsOptions = {},
): EvidenceSynthesisConstraints {
  const claimMap = evaluateOperationalClaims(evidence, nowMs, options);
  const systemHealthAssessment = deriveSystemHealthAssessment(claimMap, evidence);
  const derived = buildDeterministicFindingsAndHypotheses(claimMap, evidence);

  const supportedClaims: SupportedClaimConstraint[] = [];
  for (const finding of derived.findings) {
    if (finding.claimId === "prohibited_operation_rejected") continue;
    if (finding.evidenceIds.length === 0) continue;
    supportedClaims.push({
      claimId: finding.claimId,
      classification: finding.classification,
      validEvidenceIds: finding.evidenceIds.slice(0, 8),
      statement: finding.statement,
    });
  }

  const rawJustifiedActions = operationalRecommendedActionIdSchema.options.filter((actionId) =>
    isRecommendedActionJustified(actionId, claimMap),
  );
  const hasRemediation = rawJustifiedActions.some(
    (actionId) => RECOMMENDED_ACTION_CATALOG[actionId].kind === "remediation",
  );
  const justifiedActionIds = (
    hasRemediation
      ? rawJustifiedActions.filter((actionId) => actionId !== "monitor_healthy_baseline")
      : rawJustifiedActions
  ).slice(0, 8);

  const justifiedRunbookIds = Array.from(
    new Set([
      ...derived.relevantRunbooks,
      ...derived.retrievedRunbooks,
      ...operationalRunbookIdSchema.options.filter(
        (rbId) =>
          rbId !== "deployment_readiness_failure" &&
          isRunbookJustified(rbId, claimMap, derived.retrievedRunbooks),
      ),
    ]),
  ).slice(0, 8);

  return {
    systemHealthAssessment,
    collectedEvidenceIds: evidence.map((item) => item.id).slice(0, 32),
    supportedClaims,
    justifiedActionIds,
    justifiedRunbookIds,
    retrievedRunbookIds: derived.retrievedRunbooks,
    coverageLimitations: derived.missingEvidence.slice(0, 8),
    insufficientEvidenceSupported: Boolean(claimMap.get("insufficient_evidence")?.supported),
  };
}

export function buildConstrainedSynthesisJsonSchema(
  constraints: EvidenceSynthesisConstraints,
): Record<string, unknown> {
  const findingBranches = constraints.supportedClaims.map((claim) => ({
    type: "object",
    properties: {
      claimId: {
        type: "string",
        enum: [claim.claimId],
      },
      evidenceIds: {
        type: "array",
        minItems: 1,
        maxItems: Math.min(4, Math.max(1, claim.validEvidenceIds.length)),
        items: {
          type: "string",
          enum: claim.validEvidenceIds,
        },
      },
    },
    required: ["claimId", "evidenceIds"],
    additionalProperties: false,
  }));

  const findingsSchema: Record<string, unknown> =
    findingBranches.length === 0
      ? {
          type: "array",
          maxItems: 0,
          items: { type: "object" },
        }
      : {
          type: "array",
          minItems: 1,
          maxItems: Math.min(8, findingBranches.length),
          items:
            findingBranches.length === 1
              ? findingBranches[0]
              : {
                  anyOf: findingBranches,
                },
        };

  const actionsSchema: Record<string, unknown> =
    constraints.justifiedActionIds.length === 0
      ? {
          type: "array",
          maxItems: 0,
          items: { type: "string" },
        }
      : {
          type: "array",
          minItems: 1,
          maxItems: Math.min(6, constraints.justifiedActionIds.length),
          items: {
            type: "string",
            enum: constraints.justifiedActionIds,
          },
        };

  const runbooksSchema: Record<string, unknown> =
    constraints.justifiedRunbookIds.length === 0
      ? {
          type: "array",
          maxItems: 0,
          items: { type: "string" },
        }
      : {
          type: "array",
          maxItems: Math.min(6, constraints.justifiedRunbookIds.length),
          items: {
            type: "string",
            enum: constraints.justifiedRunbookIds,
          },
        };

  const allowHypotheses =
    constraints.systemHealthAssessment !== "healthy" && constraints.collectedEvidenceIds.length > 0;

  const buildHypothesisArraySchema = (
    classification: "supported_hypothesis" | "unverified_possibility",
  ): Record<string, unknown> =>
    !allowHypotheses
      ? {
          type: "array",
          maxItems: 0,
          items: { type: "object" },
        }
      : {
          type: "array",
          maxItems: 2,
          items: {
            type: "object",
            properties: {
              statement: {
                type: "string",
                minLength: 10,
                maxLength: 260,
              },
              classification: {
                type: "string",
                enum: [classification],
              },
              evidenceIds: {
                type: "array",
                minItems: 1,
                maxItems: Math.min(4, constraints.collectedEvidenceIds.length),
                items: {
                  type: "string",
                  enum: constraints.collectedEvidenceIds,
                },
              },
            },
            required: ["statement", "classification", "evidenceIds"],
            additionalProperties: false,
          },
        };

  return {
    type: "object",
    properties: {
      title: {
        type: "string",
        minLength: 5,
        maxLength: 140,
      },
      findings: findingsSchema,
      possibleContributingCauses: buildHypothesisArraySchema("supported_hypothesis"),
      alternativeHypotheses: buildHypothesisArraySchema("unverified_possibility"),
      missingEvidence: {
        type: "array",
        maxItems: 4,
        items: {
          type: "string",
          minLength: 5,
          maxLength: 200,
        },
      },
      recommendedActionIds: actionsSchema,
      relevantRunbooks: runbooksSchema,
      modelNote: {
        anyOf: [
          {
            type: "string",
            minLength: 5,
            maxLength: 280,
          },
          {
            type: "null",
          },
        ],
      },
    },
    required: [
      "title",
      "findings",
      "possibleContributingCauses",
      "alternativeHypotheses",
      "missingEvidence",
      "recommendedActionIds",
      "relevantRunbooks",
      "modelNote",
    ],
    additionalProperties: false,
  };
}
