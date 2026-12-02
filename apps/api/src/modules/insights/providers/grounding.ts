import {
  financialClaimIdSchema,
  financialFactIdSchema,
  insightsAnswerStatusSchema,
  insightsNarrativeResponseSchema,
  insightsRecommendationIdSchema,
  type FinancialClaimId,
  type FinancialContextSnapshot,
  type FinancialFact,
  type InsightsNarrativeResponse,
  type InsightsProviderMode,
} from "@flowledger/shared";
import { z } from "zod";
import { allowsInsufficientDataAnswer, isClaimSupported, renderValidatedClaims } from "./claims.js";
import type { AnsweredNarrativeCategory } from "./question-classifier.js";
import { ANALYTICAL_DISCLAIMER, RECOMMENDATION_ACTION_TEXT } from "./types.js";

export const MAX_LLM_RESPONSE_BYTES = 16_384;

const llmWireOutputSchema = z
  .object({
    answerStatus: insightsAnswerStatusSchema.exclude(["provider_unavailable"]),
    claimIds: z.array(financialClaimIdSchema).max(6),
    evidenceFactIds: z.array(financialFactIdSchema).max(16),
    recommendationIds: z.array(insightsRecommendationIdSchema).max(6),
    optionalNote: z.string().trim().max(260).nullable().optional().default(null),
  })
  .strict();

export type GroundingValidationResult =
  | { ok: true; response: InsightsNarrativeResponse }
  | { ok: false; reason: string };

/**
 * Model prose can be cut off by a length limit. Trim an unfinished trailing clause back to the
 * last complete sentence so partial fragments are not rendered.
 */
function tidyNarrativeText(text: string): string {
  const trimmed = text.trim();
  if (/[.!?]$/u.test(trimmed)) return trimmed;
  const lastTerminator = Math.max(
    trimmed.lastIndexOf(". "),
    trimmed.lastIndexOf("! "),
    trimmed.lastIndexOf("? "),
  );
  return lastTerminator > 0 ? trimmed.slice(0, lastTerminator + 1) : trimmed;
}

const DATA_ABSENCE_CLAIM =
  /\b(insufficient data|not enough data|no (?:information|data)|does not (?:include|contain|provide)|do(?:es)? not have|cannot (?:be )?determine|unable to determine|not available)\b/iu;

const FOREIGN_CURRENCY_PATTERN =
  /(?:[€£¥₹]|(?<![A-Za-z])(?:EUR|GBP|CAD|AUD|JPY|CHF|INR|CNY|BTC|ETH)(?![A-Za-z]))/u;

const UNSUPPORTED_CAUSAL_OR_FRAUD_PATTERN =
  /\b(?:caused by|because of (?:marketing|seasonality|seasonal|churn|competitors?|customer behavior|outages?|pricing|promotions?)|due to (?:marketing|seasonality|seasonal|churn|competitors?|promotions?|macroeconomic)|driven by (?:marketing|seasonality|churn|competitors?)|confirmed fraud|proves? fraud|fraudulent activity|definite fraud|guaranteed growth|will continue to grow)\b/iu;

const POSITIVE_REVENUE_DIRECTION_PATTERN =
  /\b(?:revenue\s+(?:increased|grew|rose|surged|climbed|went up|is up|higher)|growth\s+of\s+\d|up\s+\d+(?:\.\d+)?%)\b/iu;

const NEGATIVE_REVENUE_DIRECTION_PATTERN =
  /\b(?:revenue\s+(?:decreased|declined|dropped|fell|shrank|went down|is down|lower)|decline\s+of\s+\d|down\s+\d+(?:\.\d+)?%)\b/iu;

const ZERO_VARIANCE_STABLE_PATTERN =
  /\b(?:stable\s+(?:business|performance|revenue|trends?|activity)|consistent\s+(?:business|performance)|healthy\s+baseline|normal\s+business)\b/iu;

const INSUFFICIENT_DATA_NORMAL_PATTERN =
  /\b(?:normal\s+activity|operating\s+normally|healthy\s+activity|no\s+anomalies\s+occurred|everything\s+(?:is|looks)\s+normal)\b/iu;

const FEE_COMPLETENESS_CONTRADICTION_PATTERN =
  /\b(?:all\s+(?:processing\s+)?fees?\s+(?:are\s+)?(?:settled|known|final|complete)|net\s+revenue\s+is\s+(?:final|complete)|no\s+pending\s+fees?)\b/iu;

function containsUnsafeHtmlOrScript(text: string): boolean {
  return /<\/?[a-z][^>]*>|javascript:|data:text\/html/iu.test(text);
}

function buildAuthorizedNumberSet(context: FinancialContextSnapshot): Set<string> {
  const authorized = new Set<string>(["0"]);
  const addNumericVariants = (raw: string | null | undefined) => {
    if (!raw) return;
    const matches = raw.match(/\d+(?:,\d{3})*(?:\.\d+)?/gu);
    if (!matches) return;
    for (const token of matches) {
      const normalized = token.replaceAll(",", "");
      authorized.add(normalized);
      const parsed = Number.parseFloat(normalized);
      if (Number.isFinite(parsed)) {
        authorized.add(String(parsed));
        authorized.add(parsed.toFixed(2));
        authorized.add(parsed.toFixed(1));
      }
    }
  };

  for (const fact of context.facts) {
    addNumericVariants(fact.value);
    addNumericVariants(fact.displayValue);
    addNumericVariants(fact.comparisonValue);
    addNumericVariants(fact.changeValue);
  }
  addNumericVariants(context.analysis.interval.start);
  addNumericVariants(context.analysis.interval.end);
  addNumericVariants(context.analysis.interval.previousStart);
  addNumericVariants(context.analysis.interval.previousEnd);
  addNumericVariants(String(context.analysis.interval.durationDays));
  for (const anomaly of context.anomalies) {
    addNumericVariants(anomaly.evaluatedDate);
    addNumericVariants(anomaly.observedValue);
    addNumericVariants(anomaly.baselineMedian);
    addNumericVariants(anomaly.baselineMad);
    addNumericVariants(String(anomaly.baselineObservationCount));
    addNumericVariants(String(anomaly.threshold));
    addNumericVariants(String(anomaly.lookbackDays));
    if (anomaly.modifiedZScore !== null) {
      addNumericVariants(String(Math.abs(anomaly.modifiedZScore)));
    }
  }
  for (const provider of context.analysis.providerBreakdown) {
    addNumericVariants(String(provider.totalPayments));
    addNumericVariants(String(provider.successfulPayments));
    addNumericVariants(String(provider.failedPayments));
    addNumericVariants(String(provider.pendingPayments));
    addNumericVariants(provider.grossRevenueMinor);
    addNumericVariants(provider.knownFeesMinor);
    if (provider.successRate !== null) addNumericVariants(String(provider.successRate));
    if (provider.failureRate !== null) addNumericVariants(String(provider.failureRate));
    addNumericVariants(provider.averageSuccessfulValueMinor);
  }
  for (const insight of context.insights) {
    addNumericVariants(insight.title);
    addNumericVariants(insight.explanation);
    addNumericVariants(insight.detectionRule);
  }

  return authorized;
}

function resolvePlaceholders(
  text: string,
  factMap: ReadonlyMap<string, FinancialFact>,
): { resolved: string; referencedIds: string[]; unknownPlaceholder: string | null } {
  const referencedIds: string[] = [];
  let unknownPlaceholder: string | null = null;
  const resolved = text.replace(/\{\{fact:([a-z0-9][a-z0-9_.-]{2,79})\}\}/gu, (_full, factId) => {
    const id = String(factId);
    const fact = factMap.get(id);
    if (!fact) {
      unknownPlaceholder = id;
      return "";
    }
    referencedIds.push(id);
    return fact.displayValue;
  });
  return { resolved, referencedIds, unknownPlaceholder };
}

function hasUnsupportedNumbers(text: string, authorizedNumbers: ReadonlySet<string>): boolean {
  const matches = text.match(/\d+(?:,\d{3})*(?:\.\d+)?/gu);
  if (!matches) return false;
  for (const token of matches) {
    const normalized = token.replaceAll(",", "");
    const parsed = Number.parseFloat(normalized);
    if (authorizedNumbers.has(normalized)) continue;
    if (Number.isFinite(parsed) && authorizedNumbers.has(String(parsed))) continue;
    return true;
  }
  return false;
}

function validateSemanticNote(
  note: string,
  context: FinancialContextSnapshot,
  answerStatus: z.infer<typeof llmWireOutputSchema>["answerStatus"],
  collectedFactIds: ReadonlySet<string>,
  factMap: ReadonlyMap<string, FinancialFact>,
  authorizedNumbers: ReadonlySet<string>,
): string | null {
  if (containsUnsafeHtmlOrScript(note)) {
    return "unsafe_markup_rejected";
  }
  if (FOREIGN_CURRENCY_PATTERN.test(note)) {
    return "currency_mismatch";
  }
  if (UNSUPPORTED_CAUSAL_OR_FRAUD_PATTERN.test(note)) {
    return "unsupported_causal_claim";
  }
  if (hasUnsupportedNumbers(note, authorizedNumbers)) {
    return "unsupported_numeric_claim";
  }

  const a = context.analysis;
  const delta = BigInt(a.changes.grossRevenueDeltaMinor);
  const previous = BigInt(a.previousPeriod.grossRevenueMinor);
  if (
    POSITIVE_REVENUE_DIRECTION_PATTERN.test(note) &&
    (delta <= 0n || (previous === 0n && /%/u.test(note)))
  ) {
    return "incorrect_change_direction";
  }
  if (NEGATIVE_REVENUE_DIRECTION_PATTERN.test(note) && (delta >= 0n || previous === 0n)) {
    return "incorrect_change_direction";
  }

  if (
    context.anomalies.some((item) => item.status === "zero_variance") &&
    ZERO_VARIANCE_STABLE_PATTERN.test(note)
  ) {
    return "zero_variance_misinterpretation";
  }

  if (
    (a.isEmptyDataset ||
      context.anomalies.some((item) => item.status === "insufficient_history")) &&
    INSUFFICIENT_DATA_NORMAL_PATTERN.test(note)
  ) {
    return "insufficient_data_misinterpretation";
  }

  if (
    (!a.netRevenueComplete || a.pendingFeePayments > 0) &&
    FEE_COMPLETENESS_CONTRADICTION_PATTERN.test(note)
  ) {
    return "fee_completeness_contradiction";
  }

  if (answerStatus === "answered" && DATA_ABSENCE_CLAIM.test(note)) {
    const citesOnlyAvailableFacts = Array.from(collectedFactIds).every(
      (id) => factMap.get(id)?.availability === "available",
    );
    if (citesOnlyAvailableFacts) {
      return "contradicts_available_facts";
    }
  }

  return null;
}

function categoryForStatus(
  status: z.infer<typeof llmWireOutputSchema>["answerStatus"],
  expected: AnsweredNarrativeCategory,
): InsightsNarrativeResponse["category"] {
  if (status === "insufficient_data") return "insufficient_data";
  if (status === "unsupported_question") return "unsupported_request";
  return expected;
}

function serverLimitations(context: FinancialContextSnapshot): string[] {
  const limitations = new Set<string>();
  if (context.analysis.interval.partialCurrentDayIncluded) {
    limitations.add(`Includes partial current UTC day activity as of ${context.sourceDataAt}.`);
  }
  if (!context.analysis.netRevenueComplete) {
    limitations.add(
      `${context.analysis.pendingFeePayments} succeeded payment(s) have pending processing fees; net revenue reflects known fees only.`,
    );
  }
  if (BigInt(context.analysis.previousPeriod.grossRevenueMinor) === 0n) {
    limitations.add(
      "Prior comparison period recorded $0.00 gross revenue, so relative percentage revenue change is unavailable.",
    );
  }
  if (context.analysis.successRate === null) {
    limitations.add("No settled (succeeded or failed) payments exist in the selected period.");
  }
  if (context.anomalies.some((item) => item.status === "insufficient_history")) {
    limitations.add(
      "Fewer than 7 prior UTC days of operating history exist for a full rolling anomaly baseline.",
    );
  }
  if (context.anomalies.some((item) => item.status === "zero_variance")) {
    limitations.add(
      "Rolling baseline has zero dispersion (MAD = 0); a MAD z-score is undefined and does not imply stable performance.",
    );
  }
  return Array.from(limitations).slice(0, 8);
}

export function validateAndGroundLlmOutput(
  rawText: string,
  options: {
    context: FinancialContextSnapshot;
    providerMode: InsightsProviderMode;
    model: string;
    /** Server-owned category used for answered responses; model-selected categories are ignored. */
    expectedCategory: AnsweredNarrativeCategory;
    usage?: {
      promptTokens: number | null;
      completionTokens: number | null;
      totalTokens: number | null;
    } | null;
    now?: Date;
  },
): GroundingValidationResult {
  if (Buffer.byteLength(rawText, "utf8") > MAX_LLM_RESPONSE_BYTES) {
    return { ok: false, reason: "response_oversized" };
  }

  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return { ok: false, reason: "malformed_json" };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "malformed_json" };
  }

  const parsedWire = llmWireOutputSchema.safeParse(parsedJson);
  if (!parsedWire.success) {
    return { ok: false, reason: "schema_validation_failed" };
  }

  const wire = parsedWire.data;
  const factMap = new Map(options.context.facts.map((fact) => [fact.id, fact]));

  for (const factId of wire.evidenceFactIds) {
    if (!factMap.has(factId)) {
      return { ok: false, reason: "unknown_evidence_fact_id" };
    }
  }

  const uniqueClaimIds: FinancialClaimId[] = Array.from(new Set(wire.claimIds));
  for (const claimId of uniqueClaimIds) {
    if (!isClaimSupported(claimId, options.context)) {
      return { ok: false, reason: "unsupported_claim_precondition" };
    }
  }

  if (wire.answerStatus === "answered" && uniqueClaimIds.length === 0) {
    return { ok: false, reason: "missing_supported_claims" };
  }

  if (
    wire.answerStatus === "insufficient_data" &&
    !allowsInsufficientDataAnswer(options.context, options.expectedCategory)
  ) {
    return { ok: false, reason: "false_insufficient_data" };
  }

  let validatedNote: string | null = null;
  const placeholderFactIds: string[] = [];
  if (wire.optionalNote && wire.optionalNote.trim().length > 0) {
    const resolvedNote = resolvePlaceholders(tidyNarrativeText(wire.optionalNote), factMap);
    if (resolvedNote.unknownPlaceholder) {
      return { ok: false, reason: "unknown_fact_placeholder" };
    }
    placeholderFactIds.push(...resolvedNote.referencedIds);
    const noteFactSet = new Set<string>([...wire.evidenceFactIds, ...resolvedNote.referencedIds]);
    const authorizedNumbers = buildAuthorizedNumberSet(options.context);
    const noteError = validateSemanticNote(
      resolvedNote.resolved,
      options.context,
      wire.answerStatus,
      noteFactSet,
      factMap,
      authorizedNumbers,
    );
    if (noteError) {
      return { ok: false, reason: noteError };
    }
    validatedNote = resolvedNote.resolved;
  }

  let summary: string;
  let sections: InsightsNarrativeResponse["sections"];
  let renderedFactIds: string[];

  if (wire.answerStatus === "unsupported_question") {
    summary =
      "That request is outside the read-only financial insights scope for the authorized merchant and selected UTC period.";
    sections = [];
    renderedFactIds = [];
    validatedNote = null;
  } else if (uniqueClaimIds.length > 0) {
    const rendered = renderValidatedClaims(uniqueClaimIds, options.context);
    summary = rendered.summary;
    sections = rendered.sections;
    renderedFactIds = rendered.factIds;
  } else {
    // answerStatus === "insufficient_data" with zero explicit claimIds (permitted only when
    // allowsInsufficientDataAnswer passed above).
    summary =
      "Available data in the selected UTC period is insufficient to compute the requested comparison or baseline.";
    sections = [];
    renderedFactIds = [];
  }

  const collectedFactIds = Array.from(
    new Set([...renderedFactIds, ...wire.evidenceFactIds, ...placeholderFactIds]),
  ).slice(0, 20);

  if (wire.answerStatus === "answered" && collectedFactIds.length === 0) {
    return { ok: false, reason: "missing_evidence_facts" };
  }

  const uniqueRecommendations = Array.from(new Set(wire.recommendationIds));
  const suggestedActions = uniqueRecommendations.map((id) => RECOMMENDATION_ACTION_TEXT[id]);

  const response = insightsNarrativeResponseSchema.parse({
    status: wire.answerStatus,
    providerMode: options.providerMode,
    authoritativeProvider: options.providerMode,
    isLlmGenerated: options.providerMode !== "rules",
    fallbackUsed: false,
    fallbackReason: null,
    model: options.model,
    category: categoryForStatus(wire.answerStatus, options.expectedCategory),
    claimIds: uniqueClaimIds,
    summary,
    modelNote: validatedNote,
    sections,
    evidenceFactIds: collectedFactIds,
    recommendationIds: uniqueRecommendations,
    suggestedActions,
    dataLimitations: serverLimitations(options.context),
    disclaimer: ANALYTICAL_DISCLAIMER,
    generatedAt: (options.now ?? new Date()).toISOString(),
    contextFingerprint: options.context.contextFingerprint,
    contextSchemaVersion: options.context.contextSchemaVersion,
    promptTemplateVersion: options.context.promptTemplateVersion,
    usage: options.usage ?? null,
  });

  return { ok: true, response };
}
