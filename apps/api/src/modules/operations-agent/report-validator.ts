import {
  operationalClaimIdSchema,
  operationalRecommendedActionIdSchema,
  operationalRunbookIdSchema,
  structuredIncidentReportSchema,
  type IncidentRecommendedAction,
  type IncidentReportFinding,
  type IncidentReportHypothesis,
  type InvestigationStatus,
  type InvestigationTerminationReason,
  type OperationalClaimId,
  type OperationalEvidence,
  type OperationalRecommendedActionId,
  type OperationalRunbookId,
  type OperationsProviderMode,
  type StructuredIncidentReport,
} from "@flowledger/shared";
import { z } from "zod";
import {
  buildDeterministicFindingsAndHypotheses,
  deriveSystemHealthAssessment,
  evaluateOperationalClaims,
  isEvidenceStale,
  RECOMMENDED_ACTION_CATALOG,
} from "./claims.js";
import { containsPromptInjectionAttempt, sanitizeOperationalText } from "./sanitize.js";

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
  /\b(?:directly\s+caused\s+by|definitively\s+caused|proves\s+that\s+.{1,60}\s+caused)\b/i;
const COMPLETE_COVERAGE_OVERCLAIM_PATTERN =
  /\b(?:complete\s+system\s+(?:health|coverage)|full\s+log\s+coverage|100%\s+observability|all\s+systems\s+and\s+logs\s+verified)\b/i;
const STALE_AS_CURRENT_PATTERN =
  /\b(?:currently\s+healthy|healthy\s+right\s+now|live\s+services\s+are\s+currently\s+healthy)\b/i;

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
  nowMs?: number;
}

export function buildDeterministicIncidentReport(
  ctx: BuildReportContext,
): StructuredIncidentReport {
  const claimMap = evaluateOperationalClaims(ctx.evidence, ctx.nowMs);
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

  const modeLabel =
    ctx.authoritativeProvider === "rules"
      ? ctx.fallbackUsed
        ? "Deterministic fallback report"
        : "Deterministic runbook-driven report"
      : "Evidence-grounded report";

  const summaryParts = [
    `${modeLabel} for operator query (${ctx.evidence.length} evidence observation(s) collected).`,
    `Assessed system state: ${health}.`,
    derived.symptoms.length > 0
      ? `Observed symptoms: ${derived.symptoms.slice(0, 3).join("; ")}.`
      : health === "healthy"
        ? "No degraded signals were observed across probed application services."
        : "Available operational evidence is partial or inconclusive.",
  ];

  const completionStatus: InvestigationStatus =
    ctx.completionStatus === "completed" && health === "unknown" && ctx.evidence.length === 0
      ? "inconclusive"
      : ctx.completionStatus;

  return structuredIncidentReportSchema.parse({
    title,
    executiveSummary: sanitizeOperationalText(summaryParts.join(" "), 680),
    observedSymptoms: derived.symptoms,
    systemHealthAssessment: health,
    validatedFindings: derived.findings,
    evidenceReferences: evidenceIds,
    possibleContributingCauses: derived.possibleContributingCauses,
    alternativeHypotheses: derived.alternativeHypotheses,
    missingEvidence: derived.missingEvidence,
    recommendedActions: derived.recommendedActions,
    relevantRunbooks: derived.relevantRunbooks,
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
): boolean {
  if (!text) return false;
  if (
    /\b(?:redis\s+(?:is\s+(?:down|unavailable|offline)|outage))\b/i.test(text) &&
    !claimMap.get("redis_unavailable")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:postgres(?:ql)?\s+(?:is\s+(?:down|unavailable|offline)|outage)|database\s+outage)\b/i.test(
      text,
    ) &&
    !claimMap.get("postgres_unavailable")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:blockchain\s+rpc\s+(?:is\s+(?:down|unavailable|offline)|outage))\b/i.test(text) &&
    !claimMap.get("blockchain_rpc_unavailable")?.supported
  ) {
    return true;
  }
  if (
    /\b(?:all\s+(?:platform\s+)?services\s+are\s+healthy|entire\s+system\s+is\s+healthy)\b/i.test(
      text,
    ) &&
    !claimMap.get("services_healthy")?.supported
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
        rejectedEvidenceRefs: foreignEvidence,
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
      rejectedEvidenceRefs,
    };
  }

  const nowMs = ctx.nowMs ?? Date.now();
  const claimMap = evaluateOperationalClaims(ctx.evidence, nowMs);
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

  // Ensure narrative fields (including non-authoritative modelNote) do not assert unsupported incidents/health.
  for (const narrative of [draft.executiveSummary ?? "", draft.modelNote ?? ""]) {
    if (hasUnsupportedNarrativeAssertion(narrative, claimMap)) {
      return {
        ok: false,
        reason: "unsupported_narrative_assertion",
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
      rejectedClaims,
      rejectedEvidenceRefs: badFindingEvidenceRefs,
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
      rejectedClaims,
      rejectedEvidenceRefs: [],
    };
  }

  if (badFindingEvidenceRefs.length > 0) {
    return {
      ok: false,
      reason: "unrelated_evidence_for_claim",
      rejectedClaims: [],
      rejectedEvidenceRefs: Array.from(new Set(badFindingEvidenceRefs)),
    };
  }

  // Always include deterministic verified findings so critical anomalies cannot be silently dropped.
  for (const detFinding of deterministic.findings) {
    if (!seenClaimIds.has(detFinding.claimId)) {
      seenClaimIds.add(detFinding.claimId);
      acceptedFindings.push(detFinding);
    }
  }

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
      valid.push({
        statement: sanitizeOperationalText(item.statement, 340),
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
      rejectedEvidenceRefs: causesCheck.badRefs,
    };
  }
  const altsCheck = filterHypotheses(draft.alternativeHypotheses);
  if (!altsCheck.ok) {
    return {
      ok: false,
      reason: "fabricated_evidence_reference",
      rejectedClaims: [],
      rejectedEvidenceRefs: altsCheck.badRefs,
    };
  }

  const validRunbooks: OperationalRunbookId[] = [];
  const runbookSet = new Set<OperationalRunbookId>(deterministic.relevantRunbooks);
  for (const rawRb of draft.relevantRunbooks) {
    const parsedRb = operationalRunbookIdSchema.safeParse(rawRb);
    if (parsedRb.success) runbookSet.add(parsedRb.data);
  }
  validRunbooks.push(...Array.from(runbookSet).slice(0, 9));

  const actionSet = new Set<OperationalRecommendedActionId>(
    deterministic.recommendedActions.map((a) => a.actionId),
  );
  for (const rawAction of draft.recommendedActionIds) {
    const parsedAction = operationalRecommendedActionIdSchema.safeParse(rawAction);
    if (parsedAction.success) actionSet.add(parsedAction.data);
  }
  const recommendedActions: IncidentRecommendedAction[] = Array.from(actionSet)
    .slice(0, 8)
    .map((id) => ({
      ...RECOMMENDED_ACTION_CATALOG[id],
      humanOperatedOnly: true as const,
    }));

  const mergedCauses =
    causesCheck.valid.length > 0 ? causesCheck.valid : deterministic.possibleContributingCauses;
  const mergedAlts =
    altsCheck.valid.length > 0 ? altsCheck.valid : deterministic.alternativeHypotheses;

  const missingEvidence = Array.from(
    new Set([
      ...draft.missingEvidence.map((m) => sanitizeOperationalText(m, 240)),
      ...deterministic.missingEvidence,
    ]),
  ).slice(0, 12);

  const evidenceRefs = Array.from(
    new Set([...draft.evidenceIds, ...ctx.evidence.map((e) => e.id)]),
  ).slice(0, 32);

  const safeTitle = draft.title
    ? sanitizeOperationalText(draft.title, 150)
    : `Operations Investigation Report (${health})`;
  const safeSummary = draft.executiveSummary
    ? sanitizeOperationalText(draft.executiveSummary, 660)
    : buildDeterministicIncidentReport({
        ...ctx,
        authoritativeProvider: ctx.configuredProvider,
        isLlmGenerated: true,
        fallbackUsed: false,
        fallbackReason: null,
      }).executiveSummary;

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
      executiveSummary: safeSummary,
      observedSymptoms: deterministic.symptoms,
      systemHealthAssessment: health,
      validatedFindings: acceptedFindings.slice(0, 20),
      evidenceReferences: evidenceRefs,
      possibleContributingCauses: mergedCauses.slice(0, 8),
      alternativeHypotheses: mergedAlts.slice(0, 8),
      missingEvidence,
      recommendedActions,
      relevantRunbooks: validRunbooks,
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
