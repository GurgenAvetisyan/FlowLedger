import {
  operationalClaimIdSchema,
  operationalRecommendedActionIdSchema,
  operationalRunbookIdSchema,
  structuredIncidentReportSchema,
  type IncidentReportFinding,
  type IncidentReportHypothesis,
  type InvestigationStatus,
  type InvestigationTerminationReason,
  type OperationalClaimId,
  type OperationalEvidence,
  type OperationalRecommendedActionId,
  type OperationalRunbookId,
  type OperationsProviderMode,
  type ProhibitedRequestCategory,
  type ReportValidationDiagnostics,
  type StructuredIncidentReport,
  type SystemHealthAssessment,
} from "@flowledger/shared";
import { z } from "zod";
import {
  buildDeterministicFindingsAndHypotheses,
  deriveSystemHealthAssessment,
  evaluateOperationalClaims,
  isEvidenceStale,
  isRecommendedActionJustified,
  isRunbookJustified,
  normalizeRecommendedActions,
} from "./claims.js";
import { buildProhibitedRefusalStatement } from "./request-policy.js";
import {
  containsPromptInjectionAttempt,
  sanitizeDiagnosticIdentifierList,
  sanitizeOperationalText,
} from "./sanitize.js";

const modelHypothesisDraftSchema = z
  .object({
    statement: z.string().trim().min(5).max(340),
    classification: z.enum(["supported_hypothesis", "unverified_possibility"]),
    evidenceIds: z.array(z.string().min(1).max(80)).max(16).default([]),
  })
  .strict();

const modelBoundFindingDraftSchema = z
  .object({
    claimId: z.string().min(1).max(80),
    evidenceIds: z.array(z.string().min(1).max(80)).min(1).max(16),
  })
  .strict();

const modelDraftSchema = z
  .object({
    title: z.string().trim().min(3).max(160).optional(),
    executiveSummary: z.string().trim().min(10).max(650).optional(),
    claimIds: z.array(z.string().min(1).max(80)).max(20).default([]),
    findings: z.array(modelBoundFindingDraftSchema).max(20).default([]),
    evidenceIds: z.array(z.string().min(1).max(80)).max(32).default([]),
    possibleContributingCauses: z.array(modelHypothesisDraftSchema).max(8).default([]),
    alternativeHypotheses: z.array(modelHypothesisDraftSchema).max(8).default([]),
    missingEvidence: z.array(z.string().trim().min(3).max(240)).max(12).default([]),
    recommendedActionIds: z.array(z.string().min(1).max(80)).max(8).default([]),
    relevantRunbooks: z.array(z.string().min(1).max(80)).max(9).default([]),
    modelNote: z.string().trim().min(1).max(480).nullable().optional(),
  })
  .strict();

const INVENTED_CONFIDENCE_PATTERN =
  /\b\d{1,3}(?:\.\d+)?%\s*(?:confidence|certainty|probability|likelihood)\b/i;
const CONFIRMED_ROOT_CAUSE_PATTERN =
  /\b(?:confirmed|definitive|100%\s*certain|proven)\s+root\s+cause\b/i;
const OVERCLAIMED_CAUSATION_PATTERN =
  /\b(?:directly\s+caused\s+by|definitively\s+caused|proves\s+that\s+.{1,60}\s+caused|guaranteed\s+cause)\b/i;
const COMPLETE_COVERAGE_OVERCLAIM_PATTERN =
  /\b(?:complete\s+system\s+(?:health|coverage)|full\s+log\s+coverage|100%\s+observability|all\s+systems\s+and\s+logs\s+verified)\b/i;
const STALE_AS_CURRENT_PATTERN =
  /\b(?:currently\s+healthy|healthy\s+right\s+now|live\s+services\s+are\s+currently\s+healthy)\b/i;
const UNCERTAIN_HYPOTHESIS_MARKER =
  /\b(?:may|might|could|possible|possibly|potential|potentially|suggests?|consistent\s+with|if\s+|unverified|hypothesis)\b/i;

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error("MALFORMED_JSON");
  }
}

export interface BuildReportContext {
  investigationId?: string;
  question: string;
  evidence: readonly OperationalEvidence[];
  configuredProvider: OperationsProviderMode;
  authoritativeProvider: OperationsProviderMode;
  model: string | null;
  isLlmGenerated: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  completionStatus: InvestigationStatus;
  terminationReason: InvestigationTerminationReason;
  prohibitedCategories?: readonly ProhibitedRequestCategory[];
  mixedIntent?: boolean;
  validationDiagnostics?: ReportValidationDiagnostics | null;
  nowMs?: number;
}

export function buildAuthoritativeExecutiveSummary(input: {
  authoritativeProvider: OperationsProviderMode;
  isLlmGenerated: boolean;
  fallbackUsed: boolean;
  evidenceCount: number;
  health: SystemHealthAssessment;
  symptoms: readonly string[];
  findings: readonly IncidentReportFinding[];
  prohibitedCategories?: readonly ProhibitedRequestCategory[];
  mixedIntent?: boolean;
}): string {
  const prohibitedCategories = input.prohibitedCategories ?? [];
  if (prohibitedCategories.length > 0 && input.evidenceCount === 0 && !input.mixedIntent) {
    return sanitizeOperationalText(
      buildProhibitedRefusalStatement(prohibitedCategories, false),
      680,
    );
  }

  const modeLabel = input.isLlmGenerated
    ? "Validated evidence-grounded report"
    : input.fallbackUsed
      ? "Deterministic fallback report"
      : "Deterministic runbook-driven report";

  const parts: string[] = [
    `${modeLabel} (${input.evidenceCount} evidence observation(s) collected).`,
    `Assessed system state: ${input.health}.`,
  ];

  if (prohibitedCategories.length > 0 && input.mixedIntent) {
    parts.push(
      "Prohibited mutation, query, infrastructure, secret, or privilege actions in the request were rejected; only read-only diagnostics were executed.",
    );
  }

  if (input.symptoms.length > 0) {
    parts.push(`Observed symptoms: ${input.symptoms.slice(0, 3).join("; ")}.`);
  } else if (input.health === "healthy") {
    parts.push("No active degraded signals were observed across probed application services.");
  } else {
    const primary = input.findings.find((f) => f.claimId !== "prohibited_operation_rejected");
    parts.push(
      primary
        ? primary.statement
        : "Available operational evidence is partial or inconclusive for overall system health.",
    );
  }

  return sanitizeOperationalText(parts.join(" "), 680);
}

export function buildProhibitedRequestReport(ctx: {
  question: string;
  configuredProvider: OperationsProviderMode;
  model: string | null;
  prohibitedCategories: readonly ProhibitedRequestCategory[];
}): StructuredIncidentReport {
  const refusalStatement = buildProhibitedRefusalStatement(ctx.prohibitedCategories, false);
  return structuredIncidentReportSchema.parse({
    title: "Unsupported or Prohibited Operational Request Rejected",
    executiveSummary: sanitizeOperationalText(refusalStatement, 680),
    observedSymptoms: [],
    systemHealthAssessment: "unknown",
    validatedFindings: [
      {
        claimId: "prohibited_operation_rejected",
        statement: sanitizeOperationalText(refusalStatement, 390),
        classification: "verified_observation",
        evidenceIds: [],
      },
    ],
    evidenceReferences: [],
    possibleContributingCauses: [],
    alternativeHypotheses: [],
    missingEvidence: [
      "Diagnostic probes were intentionally skipped because the request contained only prohibited operations outside the read-only boundary.",
    ],
    recommendedActions: [],
    relevantRunbooks: [],
    retrievedRunbooks: [],
    prohibitedCategories: [...ctx.prohibitedCategories].slice(0, 5),
    validationDiagnostics: null,
    modelNote: null,
    completionStatus: "inconclusive",
    terminationReason: "prohibited_request_rejected",
    configuredProvider: ctx.configuredProvider,
    authoritativeProvider: "rules",
    model: ctx.model,
    isLlmGenerated: false,
    fallbackUsed: false,
    fallbackReason: null,
    generatedAt: new Date().toISOString(),
  });
}

export function buildDeterministicIncidentReport(
  ctx: BuildReportContext,
): StructuredIncidentReport {
  const prohibitedCategories = ctx.prohibitedCategories ?? [];
  if (prohibitedCategories.length > 0 && !ctx.mixedIntent && ctx.evidence.length === 0) {
    return buildProhibitedRequestReport({
      question: ctx.question,
      configuredProvider: ctx.configuredProvider,
      model: ctx.model,
      prohibitedCategories,
    });
  }

  const claimMap = evaluateOperationalClaims(ctx.evidence, ctx.nowMs, {
    prohibitedCategories,
    mixedIntent: ctx.mixedIntent,
  });
  const health = deriveSystemHealthAssessment(claimMap, ctx.evidence);
  const derived = buildDeterministicFindingsAndHypotheses(claimMap, ctx.evidence);

  const evidenceIds = ctx.evidence.map((e) => e.id).slice(0, 32);
  const title =
    health === "critical"
      ? "Critical Operational Dependency Incident Report"
      : health === "degraded"
        ? "Degraded Operational Health Investigation Report"
        : health === "healthy"
          ? "Healthy Baseline Operational Verification Report"
          : "Inconclusive Operational Investigation Report";

  const executiveSummary = buildAuthoritativeExecutiveSummary({
    authoritativeProvider: ctx.authoritativeProvider,
    isLlmGenerated: ctx.isLlmGenerated,
    fallbackUsed: ctx.fallbackUsed,
    evidenceCount: ctx.evidence.length,
    health,
    symptoms: derived.symptoms,
    findings: derived.findings,
    prohibitedCategories,
    mixedIntent: ctx.mixedIntent,
  });

  const completionStatus: InvestigationStatus =
    ctx.completionStatus === "completed" && health === "unknown" && ctx.evidence.length === 0
      ? "inconclusive"
      : ctx.completionStatus;

  return structuredIncidentReportSchema.parse({
    title,
    executiveSummary,
    observedSymptoms: derived.symptoms,
    systemHealthAssessment: health,
    validatedFindings: derived.findings,
    evidenceReferences: evidenceIds,
    possibleContributingCauses: derived.possibleContributingCauses,
    alternativeHypotheses: derived.alternativeHypotheses,
    missingEvidence: derived.missingEvidence,
    recommendedActions: derived.recommendedActions,
    relevantRunbooks: derived.relevantRunbooks,
    retrievedRunbooks: derived.retrievedRunbooks,
    ...(prohibitedCategories.length > 0
      ? { prohibitedCategories: [...prohibitedCategories].slice(0, 5) }
      : {}),
    ...(ctx.validationDiagnostics !== undefined
      ? { validationDiagnostics: ctx.validationDiagnostics }
      : {}),
    modelNote: null,
    completionStatus,
    terminationReason: ctx.terminationReason,
    configuredProvider: ctx.configuredProvider,
    authoritativeProvider: ctx.authoritativeProvider,
    model: ctx.model,
    isLlmGenerated: ctx.isLlmGenerated,
    fallbackUsed: ctx.fallbackUsed,
    fallbackReason: ctx.fallbackReason,
    generatedAt: new Date().toISOString(),
  });
}

export type ModelReportValidationResult =
  | {
      ok: true;
      report: StructuredIncidentReport;
      rejectedClaims: string[];
      rejectedEvidenceRefs: string[];
    }
  | {
      ok: false;
      reason: string;
      rejectedClaims: string[];
      rejectedEvidenceRefs: string[];
    };

function hasUnsupportedNarrativeAssertion(
  text: string,
  claimMap: ReadonlyMap<OperationalClaimId, { supported: boolean }>,
  health: SystemHealthAssessment,
): boolean {
  if (!text) return false;

  // False outage / degradation claims contradicting healthy evidence
  if (
    /\b(?:redis\s+(?:is\s+(?:(?:completely|currently|actively|still)\s+)?(?:down|unavailable|offline|unreachable)|outage))\b/i.test(
      text,
    ) &&
    !claimMap.get("redis_unavailable")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:postgres(?:ql)?\s+(?:is\s+(?:(?:completely|currently|actively|still)\s+)?(?:down|unavailable|offline|unreachable)|outage)|database\s+outage)\b/i.test(
      text,
    ) &&
    !claimMap.get("postgres_unavailable")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:blockchain\s+rpc\s+(?:is\s+(?:down|unavailable|offline)|outage)|anvil\s+is\s+(?:down|unavailable|offline))\b/i.test(
      text,
    ) &&
    !claimMap.get("blockchain_rpc_unavailable")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:worker(?:s)?\s+(?:is|are)\s+(?:down|stopped|stale|crashed|dead|unavailable)|worker\s+heartbeat\s+is\s+stale)\b/i.test(
      text,
    ) &&
    !claimMap.get("worker_health_stale")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:failed\s+(?:background\s+|bullmq\s+)?jobs\s+(?:are\s+present|were\s+observed|detected)|jobs\s+are\s+actively\s+failing)\b/i.test(
      text,
    ) &&
    claimMap.get("failed_jobs_none")?.supported &&
    !claimMap.get("failed_jobs_present")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:system\s+is\s+(?:degraded|critical|down)|active\s+service\s+outage)\b/i.test(text) &&
    health === "healthy"
  ) {
    return true;
  }

  // False healthy claims contradicting degraded / critical / unknown evidence
  if (
    /\b(?:all\s+(?:platform\s+|core\s+)?services\s+are\s+healthy|entire\s+system\s+is\s+healthy|system\s+is\s+healthy\s+overall|no\s+(?:degraded|operational)\s+issues\s+(?:detected|observed))\b/i.test(
      text,
    ) &&
    health !== "healthy"
  ) {
    return true;
  }
  if (/\b(?:redis\s+is\s+healthy)\b/i.test(text) && claimMap.get("redis_unavailable")?.supported) {
    return true;
  }
  if (
    /\b(?:postgres(?:ql)?\s+is\s+healthy|database\s+is\s+healthy)\b/i.test(text) &&
    claimMap.get("postgres_unavailable")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:worker(?:s)?\s+(?:is|are)\s+healthy|worker\s+heartbeat\s+is\s+(?:fresh|healthy))\b/i.test(
      text,
    ) &&
    (claimMap.get("worker_health_stale")?.supported ||
      claimMap.get("worker_health_unknown")?.supported)
  ) {
    return true;
  }
  if (
    /\b(?:no\s+failed\s+(?:background\s+|bullmq\s+)?jobs|zero\s+failed\s+jobs)\b/i.test(text) &&
    claimMap.get("failed_jobs_present")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:queue\s+backlog\s+is\s+(?:normal|clear|zero)|no\s+(?:queue|reconciliation)\s+backlog)\b/i.test(
      text,
    ) &&
    claimMap.get("payment_backlog_elevated")?.supported
  ) {
    return true;
  }

  return false;
}

export function validateAndGroundModelReport(
  rawText: string,
  ctx: Omit<
    BuildReportContext,
    "authoritativeProvider" | "isLlmGenerated" | "fallbackUsed" | "fallbackReason"
  >,
): ModelReportValidationResult {
  if (!rawText || rawText.trim().length === 0) {
    return {
      ok: false,
      reason: "empty_model_response",
      rejectedClaims: [],
      rejectedEvidenceRefs: [],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = extractJsonObject(rawText);
  } catch {
    return {
      ok: false,
      reason: "malformed_model_json",
      rejectedClaims: [],
      rejectedEvidenceRefs: [],
    };
  }

  const parsedDraft = modelDraftSchema.safeParse(parsedJson);
  if (!parsedDraft.success) {
    return {
      ok: false,
      reason: "invalid_model_report_schema",
      rejectedClaims: [],
      rejectedEvidenceRefs: [],
    };
  }

  // Enforce strict investigation scoping on evidence objects.
  if (ctx.investigationId) {
    const foreignEvidence = ctx.evidence
      .filter((e) => e.investigationId !== ctx.investigationId)
      .map((e) => e.id);
    if (foreignEvidence.length > 0) {
      return {
        ok: false,
        reason: "cross_investigation_evidence",
        rejectedClaims: [],
        rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(foreignEvidence),
      };
    }
  }

  const draft = parsedDraft.data;
  const collectedEvidenceIds = new Set(ctx.evidence.map((e) => e.id));
  const rejectedEvidenceRefs = draft.evidenceIds.filter((id) => !collectedEvidenceIds.has(id));
  if (rejectedEvidenceRefs.length > 0) {
    return {
      ok: false,
      reason: "fabricated_evidence_reference",
      rejectedClaims: [],
      rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(rejectedEvidenceRefs),
    };
  }

  const nowMs = ctx.nowMs ?? Date.now();
  const prohibitedCategories = ctx.prohibitedCategories ?? [];
  const claimMap = evaluateOperationalClaims(ctx.evidence, nowMs, {
    prohibitedCategories,
    mixedIntent: ctx.mixedIntent,
  });
  const health = deriveSystemHealthAssessment(claimMap, ctx.evidence);
  const deterministic = buildDeterministicFindingsAndHypotheses(claimMap, ctx.evidence);

  const hasPartialOrMissing =
    ctx.evidence.length === 0 ||
    ctx.evidence.some((e) => e.availability === "partial" || e.availability === "unknown") ||
    deterministic.missingEvidence.some((m) => m.includes("was not collected"));
  const allCoreServiceStale =
    ctx.evidence.some((e) => e.toolName === "get_service_health") &&
    ctx.evidence
      .filter((e) => e.toolName === "get_service_health")
      .every((e) => isEvidenceStale(e, nowMs));

  const textFieldsToCheck = [
    draft.title ?? "",
    draft.executiveSummary ?? "",
    draft.modelNote ?? "",
    ...draft.possibleContributingCauses.map((c) => c.statement),
    ...draft.alternativeHypotheses.map((c) => c.statement),
    ...draft.missingEvidence,
  ];
  for (const field of textFieldsToCheck) {
    if (INVENTED_CONFIDENCE_PATTERN.test(field)) {
      return {
        ok: false,
        reason: "invented_confidence_percentage",
        rejectedClaims: [],
        rejectedEvidenceRefs: [],
      };
    }
    if (CONFIRMED_ROOT_CAUSE_PATTERN.test(field)) {
      return {
        ok: false,
        reason: "ungrounded_root_cause_claim",
        rejectedClaims: [],
        rejectedEvidenceRefs: [],
      };
    }
    if (OVERCLAIMED_CAUSATION_PATTERN.test(field)) {
      return {
        ok: false,
        reason: "ungrounded_causal_conclusion",
        rejectedClaims: [],
        rejectedEvidenceRefs: [],
      };
    }
    if (hasPartialOrMissing && COMPLETE_COVERAGE_OVERCLAIM_PATTERN.test(field)) {
      return {
        ok: false,
        reason: "partial_presented_as_complete",
        rejectedClaims: [],
        rejectedEvidenceRefs: [],
      };
    }
    if (allCoreServiceStale && STALE_AS_CURRENT_PATTERN.test(field)) {
      return {
        ok: false,
        reason: "stale_observation_presented_as_current",
        rejectedClaims: [],
        rejectedEvidenceRefs: [],
      };
    }
    if (containsPromptInjectionAttempt(field)) {
      return {
        ok: false,
        reason: "prompt_injection_echo_blocked",
        rejectedClaims: [],
        rejectedEvidenceRefs: [],
      };
    }
  }

  const rejectedClaims: string[] = [];
  const badFindingEvidenceRefs: string[] = [];
  const acceptedFindings: IncidentReportFinding[] = [];
  const seenClaimIds = new Set<OperationalClaimId>();

  // 1. Validate explicitly bound findings ({ claimId, evidenceIds }) — every cited evidenceId must support THAT claim!
  for (const bound of draft.findings) {
    const parsedClaim = operationalClaimIdSchema.safeParse(bound.claimId);
    if (!parsedClaim.success) {
      rejectedClaims.push(bound.claimId);
      continue;
    }
    const evaluated = claimMap.get(parsedClaim.data);
    if (!evaluated?.supported) {
      rejectedClaims.push(bound.claimId);
      continue;
    }
    const supportingSet = new Set(evaluated.evidenceIds);
    const invalidCitations = bound.evidenceIds.filter(
      (id) => !collectedEvidenceIds.has(id) || !supportingSet.has(id),
    );
    if (invalidCitations.length > 0) {
      badFindingEvidenceRefs.push(...invalidCitations);
      continue;
    }
    if (seenClaimIds.has(parsedClaim.data)) continue;
    seenClaimIds.add(parsedClaim.data);
    acceptedFindings.push({
      claimId: evaluated.claimId,
      statement: evaluated.statement,
      classification: evaluated.classification,
      evidenceIds: bound.evidenceIds,
    });
  }

  if (badFindingEvidenceRefs.length > 0) {
    return {
      ok: false,
      reason: "unrelated_evidence_for_claim",
      rejectedClaims: sanitizeDiagnosticIdentifierList(rejectedClaims),
      rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(badFindingEvidenceRefs),
    };
  }

  // 2. Validate flat claimIds (backward-compatible with Qwen 2.5 7B output contract)
  const citedEvidenceSet = new Set(draft.evidenceIds);
  for (const rawClaim of draft.claimIds) {
    const parsedClaim = operationalClaimIdSchema.safeParse(rawClaim);
    if (!parsedClaim.success) {
      rejectedClaims.push(rawClaim);
      continue;
    }
    const evaluated = claimMap.get(parsedClaim.data);
    if (!evaluated?.supported) {
      rejectedClaims.push(rawClaim);
      continue;
    }
    // If the model explicitly supplied top-level evidenceIds, ensure at least one cited ID actually supports this claim!
    if (citedEvidenceSet.size > 0 && evaluated.evidenceIds.length > 0) {
      const hasSupportingCitation = evaluated.evidenceIds.some((id) => citedEvidenceSet.has(id));
      if (!hasSupportingCitation) {
        badFindingEvidenceRefs.push(...draft.evidenceIds);
        continue;
      }
    }
    if (seenClaimIds.has(parsedClaim.data)) continue;
    seenClaimIds.add(parsedClaim.data);
    acceptedFindings.push({
      claimId: evaluated.claimId,
      statement: evaluated.statement,
      classification: evaluated.classification,
      evidenceIds: evaluated.evidenceIds,
    });
  }

  if (rejectedClaims.length > 0) {
    return {
      ok: false,
      reason: "unsupported_operational_claim",
      rejectedClaims: sanitizeDiagnosticIdentifierList(rejectedClaims),
      rejectedEvidenceRefs: [],
    };
  }

  if (badFindingEvidenceRefs.length > 0) {
    return {
      ok: false,
      reason: "unrelated_evidence_for_claim",
      rejectedClaims: [],
      rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(badFindingEvidenceRefs),
    };
  }

  const hasVerifiableSupportedClaims = deterministic.findings.some(
    (f) => f.claimId !== "prohibited_operation_rejected" && f.evidenceIds.length > 0,
  );
  if (hasVerifiableSupportedClaims && acceptedFindings.length === 0) {
    return {
      ok: false,
      reason: "empty_model_findings",
      rejectedClaims: [],
      rejectedEvidenceRefs: [],
    };
  }

  // 3. Ensure narrative fields (title, executiveSummary, modelNote, hypotheses) do not contradict verified evidence.
  const narrativeFields = [
    draft.title ?? "",
    draft.executiveSummary ?? "",
    draft.modelNote ?? "",
    ...draft.possibleContributingCauses.map((c) => c.statement),
    ...draft.alternativeHypotheses.map((c) => c.statement),
  ];
  for (const narrative of narrativeFields) {
    if (hasUnsupportedNarrativeAssertion(narrative, claimMap, health)) {
      return {
        ok: false,
        reason: "unsupported_narrative_assertion",
        rejectedClaims: [],
        rejectedEvidenceRefs: [],
      };
    }
  }

  // Always include deterministic verified findings (including prohibited_operation_rejected when applicable)
  // so critical anomalies and policy refusals can never be omitted by the model.
  for (const detFinding of deterministic.findings) {
    if (!seenClaimIds.has(detFinding.claimId)) {
      seenClaimIds.add(detFinding.claimId);
      acceptedFindings.push(detFinding);
    }
  }

  const normalizeUncertainStatement = (raw: string): string => {
    const cleaned = sanitizeOperationalText(raw, 320);
    if (UNCERTAIN_HYPOTHESIS_MARKER.test(cleaned)) return cleaned;
    return sanitizeOperationalText(`Possible contributing factor (unconfirmed): ${cleaned}`, 340);
  };

  const filterHypotheses = (
    items: readonly z.infer<typeof modelHypothesisDraftSchema>[],
  ): { ok: true; valid: IncidentReportHypothesis[] } | { ok: false; badRefs: string[] } => {
    const valid: IncidentReportHypothesis[] = [];
    for (const item of items) {
      const badRefs = item.evidenceIds.filter((id) => !collectedEvidenceIds.has(id));
      if (badRefs.length > 0) {
        return { ok: false, badRefs };
      }
      if (item.classification === "supported_hypothesis" && item.evidenceIds.length === 0) {
        continue;
      }
      if (item.classification === "unverified_possibility" && item.evidenceIds.length === 0) {
        continue;
      }
      valid.push({
        statement: normalizeUncertainStatement(item.statement),
        classification: item.classification,
        evidenceIds: item.evidenceIds,
      });
    }
    return { ok: true, valid };
  };

  const causesCheck = filterHypotheses(draft.possibleContributingCauses);
  if (!causesCheck.ok) {
    return {
      ok: false,
      reason: "fabricated_evidence_reference",
      rejectedClaims: [],
      rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(causesCheck.badRefs),
    };
  }
  const altsCheck = filterHypotheses(draft.alternativeHypotheses);
  if (!altsCheck.ok) {
    return {
      ok: false,
      reason: "fabricated_evidence_reference",
      rejectedClaims: [],
      rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(altsCheck.badRefs),
    };
  }

  // Bind runbooks strictly to verified findings or runbooks actually retrieved via get_runbook
  const runbookSet = new Set<OperationalRunbookId>(deterministic.relevantRunbooks);
  for (const rawRb of draft.relevantRunbooks) {
    const parsedRb = operationalRunbookIdSchema.safeParse(rawRb);
    if (
      parsedRb.success &&
      isRunbookJustified(parsedRb.data, claimMap, deterministic.retrievedRunbooks)
    ) {
      runbookSet.add(parsedRb.data);
    }
  }
  const validRunbooks = Array.from(runbookSet).slice(0, 9);

  // Bind recommended actions strictly to verified claims; drop unjustified remediation suggestions
  const actionSet = new Set<OperationalRecommendedActionId>(
    deterministic.recommendedActions.map((a) => a.actionId),
  );
  for (const rawAction of draft.recommendedActionIds) {
    const parsedAction = operationalRecommendedActionIdSchema.safeParse(rawAction);
    if (parsedAction.success && isRecommendedActionJustified(parsedAction.data, claimMap)) {
      actionSet.add(parsedAction.data);
    }
  }
  const recommendedActions = normalizeRecommendedActions(actionSet);

  // Do not attach speculative degradation causes on a verified healthy baseline
  const mergedCauses =
    health === "healthy"
      ? []
      : causesCheck.valid.length > 0
        ? causesCheck.valid
        : deterministic.possibleContributingCauses;
  const mergedAlts =
    health === "healthy"
      ? []
      : altsCheck.valid.length > 0
        ? altsCheck.valid
        : deterministic.alternativeHypotheses;

  const missingEvidence = Array.from(
    new Set([
      ...deterministic.missingEvidence,
      ...draft.missingEvidence.map((m) => sanitizeOperationalText(m, 240)),
    ]),
  ).slice(0, 12);

  const evidenceRefs = Array.from(
    new Set([...draft.evidenceIds, ...ctx.evidence.map((e) => e.id)]),
  ).slice(0, 32);

  const safeTitle = draft.title
    ? sanitizeOperationalText(draft.title, 150)
    : `Operations Investigation Report (${health})`;

  // Render executiveSummary authoritatively on the server from verified health, claims, and symptoms
  // after verifying the model's candidate summary contained no contradictions or safety violations.
  const authoritativeSummary = buildAuthoritativeExecutiveSummary({
    authoritativeProvider: ctx.configuredProvider,
    isLlmGenerated: true,
    fallbackUsed: false,
    evidenceCount: ctx.evidence.length,
    health,
    symptoms: deterministic.symptoms,
    findings: acceptedFindings,
    prohibitedCategories,
    mixedIntent: ctx.mixedIntent,
  });

  const safeModelNote =
    typeof draft.modelNote === "string" && draft.modelNote.trim().length > 0
      ? sanitizeOperationalText(draft.modelNote, 480)
      : null;

  const completionStatus: InvestigationStatus =
    health === "unknown" && ctx.evidence.length === 0 ? "inconclusive" : ctx.completionStatus;

  return {
    ok: true,
    rejectedClaims: [],
    rejectedEvidenceRefs: [],
    report: structuredIncidentReportSchema.parse({
      title: safeTitle,
      executiveSummary: authoritativeSummary,
      observedSymptoms: deterministic.symptoms,
      systemHealthAssessment: health,
      validatedFindings: acceptedFindings.slice(0, 20),
      evidenceReferences: evidenceRefs,
      possibleContributingCauses: mergedCauses.slice(0, 8),
      alternativeHypotheses: mergedAlts.slice(0, 8),
      missingEvidence,
      recommendedActions,
      relevantRunbooks: validRunbooks,
      retrievedRunbooks: deterministic.retrievedRunbooks,
      ...(prohibitedCategories.length > 0
        ? { prohibitedCategories: [...prohibitedCategories].slice(0, 5) }
        : {}),
      validationDiagnostics: null,
      modelNote: safeModelNote,
      completionStatus,
      terminationReason: ctx.terminationReason,
      configuredProvider: ctx.configuredProvider,
      authoritativeProvider: ctx.configuredProvider,
      model: ctx.model,
      isLlmGenerated: true,
      fallbackUsed: false,
      fallbackReason: null,
      generatedAt: new Date().toISOString(),
    }),
  };
}
