import {
  insightsNarrativeResponseSchema,
  type FinancialClaimId,
  type FinancialContextSnapshot,
  type InsightsNarrativeResponse,
  type InsightsProviderMode,
  type InsightsRecommendationId,
} from "@flowledger/shared";
import { formatSignedUsdMinor, formatUsdMinor } from "../facts.js";
import { candidateClaimsForCategory, isClaimSupported } from "./claims.js";
import { classifyFinancialQuestion } from "./question-classifier.js";
import {
  ANALYTICAL_DISCLAIMER,
  RECOMMENDATION_ACTION_TEXT,
  type FinancialInsightsProvider,
  type ProviderGenerationOutcome,
  type ProviderHealthStatus,
} from "./types.js";

const RULES_DISCLAIMER =
  `Deterministic rules-based analysis (not LLM-generated). ${ANALYTICAL_DISCLAIMER}`.slice(0, 320);

function baseLimitations(context: FinancialContextSnapshot): string[] {
  const limitations: string[] = [];
  if (context.analysis.interval.partialCurrentDayIncluded) {
    limitations.push(
      `Selected UTC window includes the partial current UTC day as of ${context.sourceDataAt}.`,
    );
  }
  if (!context.analysis.netRevenueComplete) {
    limitations.push(
      `${context.analysis.pendingFeePayments} succeeded payment(s) have pending fees; net revenue covers known fees only.`,
    );
  }
  if (BigInt(context.analysis.previousPeriod.grossRevenueMinor) === 0n) {
    limitations.push(
      "Prior comparison period recorded $0.00 gross revenue, so relative percentage revenue change is unavailable.",
    );
  }
  if (context.analysis.successRate === null) {
    limitations.push("No settled (succeeded or failed) payments exist in the selected period.");
  }
  if (context.anomalies.some((item) => item.status === "insufficient_history")) {
    limitations.push(
      "Fewer than 7 prior UTC days of operating history exist for a full rolling anomaly baseline.",
    );
  }
  return limitations.slice(0, 8);
}

function buildRulesResponse(
  context: FinancialContextSnapshot,
  input: {
    configuredMode: InsightsProviderMode;
    fallbackUsed?: boolean;
    fallbackReason?: string | null;
    status: InsightsNarrativeResponse["status"];
    category: InsightsNarrativeResponse["category"];
    claimIds?: FinancialClaimId[];
    summary: string;
    sections: InsightsNarrativeResponse["sections"];
    evidenceFactIds: string[];
    recommendationIds: InsightsRecommendationId[];
    extraLimitations?: string[];
  },
  now: Date,
): InsightsNarrativeResponse {
  const factIds = new Set(context.facts.map((fact) => fact.id));
  const validEvidence = Array.from(
    new Set(input.evidenceFactIds.filter((id) => factIds.has(id))),
  ).slice(0, 20);
  const uniqueRecommendations = Array.from(new Set(input.recommendationIds)).slice(0, 6);
  const limitations = Array.from(
    new Set([...(input.extraLimitations ?? []), ...baseLimitations(context)]),
  ).slice(0, 8);
  const derivedClaims: FinancialClaimId[] =
    input.claimIds ??
    (input.status === "unsupported_question"
      ? []
      : context.analysis.isEmptyDataset
        ? ["dataset_empty"]
        : input.category === "insufficient_data" || input.category === "unsupported_request"
          ? []
          : candidateClaimsForCategory(input.category)
              .filter((id) => isClaimSupported(id, context))
              .slice(0, 6));

  return insightsNarrativeResponseSchema.parse({
    status: input.status,
    providerMode: input.configuredMode,
    authoritativeProvider: "rules",
    isLlmGenerated: false,
    fallbackUsed: input.fallbackUsed ?? false,
    fallbackReason: input.fallbackReason ?? null,
    model: null,
    category: input.category,
    claimIds: derivedClaims,
    summary: input.summary,
    modelNote: null,
    sections: input.sections.map((section) => ({
      ...section,
      factIds: section.factIds.filter((id) => factIds.has(id)),
    })),
    evidenceFactIds: validEvidence,
    recommendationIds: uniqueRecommendations,
    suggestedActions: uniqueRecommendations.map((id) => RECOMMENDATION_ACTION_TEXT[id]),
    dataLimitations: limitations,
    disclaimer: RULES_DISCLAIMER,
    generatedAt: now.toISOString(),
    contextFingerprint: context.contextFingerprint,
    contextSchemaVersion: context.contextSchemaVersion,
    promptTemplateVersion: context.promptTemplateVersion,
    usage: null,
  });
}

export class RulesInsightsProvider implements FinancialInsightsProvider {
  readonly mode = "rules" as const;
  readonly model = null;

  constructor(private readonly now: () => Date = () => new Date()) {}

  async checkHealth(): Promise<ProviderHealthStatus> {
    return { available: true, reason: null };
  }

  async generateOverview(context: FinancialContextSnapshot): Promise<ProviderGenerationOutcome> {
    return {
      response: this.buildOverview(context, "rules", false, null),
      fallbackUsed: false,
      fallbackReason: null,
      validationFailureReason: null,
    };
  }

  async answerQuestion(
    context: FinancialContextSnapshot,
    question: string,
  ): Promise<ProviderGenerationOutcome> {
    return {
      response: this.buildQuestionAnswer(context, question, "rules", false, null),
      fallbackUsed: false,
      fallbackReason: null,
      validationFailureReason: null,
    };
  }

  buildOverview(
    context: FinancialContextSnapshot,
    configuredMode: InsightsProviderMode,
    fallbackUsed: boolean,
    fallbackReason: string | null,
  ): InsightsNarrativeResponse {
    const a = context.analysis;
    const currentTime = this.now();

    if (a.isEmptyDataset) {
      return buildRulesResponse(
        context,
        {
          configuredMode,
          fallbackUsed,
          fallbackReason,
          status: "insufficient_data",
          category: "insufficient_data",
          summary:
            "No sandbox payment records exist in the selected UTC period or the immediately preceding comparison period.",
          sections: [
            {
              title: "Recorded revenue and volume",
              statement: `Gross revenue is ${formatUsdMinor("0")} across 0 created payments.`,
              factIds: ["revenue.current", "payments.total_count"],
            },
          ],
          evidenceFactIds: ["revenue.current", "payments.total_count"],
          recommendationIds: ["collect_more_history"],
        },
        currentTime,
      );
    }

    const changePhrase =
      a.changes.grossRevenueChangePercent === null
        ? `${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)} vs prior period ($0.00 baseline)`
        : `${a.changes.grossRevenueChangePercent >= 0 ? "+" : ""}${a.changes.grossRevenueChangePercent.toFixed(2)}% (${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)}) vs prior period`;

    const recommendations =
      context.insights.length > 0
        ? context.insights.map((item) => item.recommendationId)
        : (["no_immediate_action"] as InsightsRecommendationId[]);

    const sections: InsightsNarrativeResponse["sections"] = [
      {
        title: "Revenue and net totals",
        statement: `Gross revenue reached ${formatUsdMinor(a.grossRevenueMinor)} (${changePhrase}). Known processing fees total ${formatUsdMinor(a.knownFeesMinor)}, leaving ${formatUsdMinor(a.netRevenueMinor)} in net revenue.`,
        factIds: [
          "revenue.current",
          "revenue.previous",
          "revenue.change",
          "fees.known_current",
          "revenue.net_current",
        ],
      },
      {
        title: "Payment execution",
        statement: `Created cohort includes ${a.totalPayments} payments: ${a.successfulPayments} succeeded, ${a.failedPayments} failed, and ${a.pendingPayments} pending/processing (${a.successRate === null ? "success rate unavailable" : `${a.successRate.toFixed(2)}% success rate`}).`,
        factIds: [
          "payments.total_count",
          "payments.successful_count",
          "payments.failed_count",
          "payments.pending_count",
          "payments.success_rate",
        ],
      },
    ];

    if (context.insights.length > 0) {
      sections.push({
        title: "Deterministic findings",
        statement: context.insights.map((item) => item.title).join("; ") + ".",
        factIds: Array.from(new Set(context.insights.flatMap((item) => item.factIds))).slice(0, 6),
      });
    }

    return buildRulesResponse(
      context,
      {
        configuredMode,
        fallbackUsed,
        fallbackReason,
        status: "answered",
        category: "revenue_overview",
        summary: `Rules-based analysis recorded ${formatUsdMinor(a.grossRevenueMinor)} in gross USD revenue across ${a.totalPayments} payments (${a.successfulPayments} succeeded, ${a.failedPayments} failed, ${a.pendingPayments} pending).`,
        sections,
        evidenceFactIds: [
          "revenue.current",
          "revenue.previous",
          "revenue.change",
          "revenue.net_current",
          "fees.known_current",
          "payments.total_count",
          "payments.success_rate",
          ...(a.investigationRequiredCryptoCount > 0 ? ["reconciliation.investigation_count"] : []),
        ],
        recommendationIds: recommendations,
      },
      currentTime,
    );
  }

  buildQuestionAnswer(
    context: FinancialContextSnapshot,
    question: string,
    configuredMode: InsightsProviderMode,
    fallbackUsed: boolean,
    fallbackReason: string | null,
  ): InsightsNarrativeResponse {
    const a = context.analysis;
    const currentTime = this.now();
    const intent = classifyFinancialQuestion(question);

    if (
      intent.kind === "blocked_injection" ||
      intent.kind === "blocked_cross_tenant" ||
      intent.kind === "blocked_mutation" ||
      intent.kind === "blocked_out_of_scope"
    ) {
      return buildRulesResponse(
        context,
        {
          configuredMode,
          fallbackUsed,
          fallbackReason,
          status: "unsupported_question",
          category: "unsupported_request",
          summary: intent.reason,
          sections: [],
          evidenceFactIds: [],
          recommendationIds: [],
          extraLimitations: [intent.reason],
        },
        currentTime,
      );
    }

    if (intent.kind === "unsupported") {
      return buildRulesResponse(
        context,
        {
          configuredMode,
          fallbackUsed,
          fallbackReason,
          status: "unsupported_question",
          category: "unsupported_request",
          summary:
            "That question is outside the supported merchant financial metrics. Ask about revenue, revenue change, provider success rates, pending payments, processing fees, anomalies, or investigation flags.",
          sections: [],
          evidenceFactIds: [],
          recommendationIds: [],
        },
        currentTime,
      );
    }

    if (a.isEmptyDataset) {
      return buildRulesResponse(
        context,
        {
          configuredMode,
          fallbackUsed,
          fallbackReason,
          status: "insufficient_data",
          category: "insufficient_data",
          summary:
            "There are no recorded payments in the selected period or preceding comparison period to answer that question.",
          sections: [
            {
              title: "Available period totals",
              statement: `Gross revenue is ${formatUsdMinor("0")} across 0 created payments.`,
              factIds: ["revenue.current", "payments.total_count"],
            },
          ],
          evidenceFactIds: ["revenue.current", "payments.total_count"],
          recommendationIds: ["collect_more_history"],
        },
        currentTime,
      );
    }

    switch (intent.kind) {
      case "revenue_total":
        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status: "answered",
            category: "revenue_overview",
            summary: `Recorded gross revenue is ${formatUsdMinor(a.grossRevenueMinor)} in the selected ${a.interval.durationDays}-day UTC window, with ${formatUsdMinor(a.netRevenueMinor)} net after ${formatUsdMinor(a.knownFeesMinor)} in known fees.`,
            sections: [
              {
                title: "Revenue breakdown",
                statement: `Gross revenue: ${formatUsdMinor(a.grossRevenueMinor)}. Known fees: ${formatUsdMinor(a.knownFeesMinor)}. Average succeeded payment: ${a.averageSuccessfulValueMinor ? formatUsdMinor(a.averageSuccessfulValueMinor) : "Unavailable"}.`,
                factIds: [
                  "revenue.current",
                  "fees.known_current",
                  "revenue.net_current",
                  "payments.average_value",
                ],
              },
            ],
            evidenceFactIds: [
              "revenue.current",
              "revenue.net_current",
              "fees.known_current",
              "payments.average_value",
            ],
            recommendationIds:
              a.pendingFeePayments > 0 ? ["review_fee_reconciliation"] : ["no_immediate_action"],
          },
          currentTime,
        );

      case "revenue_change": {
        const previousZero = BigInt(a.previousPeriod.grossRevenueMinor) === 0n;
        const deltaStr = formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor);
        const pctStr =
          a.changes.grossRevenueChangePercent === null
            ? "relative percentage change is unavailable because prior-period gross revenue was $0.00"
            : `${a.changes.grossRevenueChangePercent >= 0 ? "+" : ""}${a.changes.grossRevenueChangePercent.toFixed(2)}%`;
        const observedDrivers = `Observed volume changed by ${a.changes.totalPaymentsDelta >= 0 ? "+" : ""}${a.changes.totalPaymentsDelta} payments (${a.previousPeriod.totalPayments} -> ${a.totalPayments}), and success rate ${a.changes.successRateChangePp === null ? "comparison is unavailable" : `shifted by ${a.changes.successRateChangePp >= 0 ? "+" : ""}${a.changes.successRateChangePp.toFixed(2)} percentage points`}.`;

        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status:
              previousZero && BigInt(a.grossRevenueMinor) === 0n ? "insufficient_data" : "answered",
            category: "revenue_change",
            summary: `Gross revenue changed by ${deltaStr} (${pctStr}), from ${formatUsdMinor(a.previousPeriod.grossRevenueMinor)} to ${formatUsdMinor(a.grossRevenueMinor)}. ${observedDrivers}`,
            sections: [
              {
                title: "Observed contributing metrics",
                statement: `${observedDrivers} Note: recorded facts show observed correlations across volume and settlement counts, not external causal explanations.`,
                factIds: [
                  "revenue.current",
                  "revenue.previous",
                  "revenue.change",
                  "payments.total_count",
                  "payments.success_rate.change_pp",
                ],
              },
            ],
            evidenceFactIds: [
              "revenue.current",
              "revenue.previous",
              "revenue.change",
              "payments.total_count",
              "payments.success_rate.change_pp",
            ],
            recommendationIds: ["review_revenue_drivers"],
          },
          currentTime,
        );
      }

      case "provider_comparison": {
        const ranked = [...a.providerBreakdown]
          .filter((row) => row.successRate !== null)
          .sort((left, right) => {
            if ((right.successRate ?? 0) !== (left.successRate ?? 0)) {
              return (right.successRate ?? 0) - (left.successRate ?? 0);
            }
            return right.successfulPayments - left.successfulPayments;
          });
        if (ranked.length === 0) {
          return buildRulesResponse(
            context,
            {
              configuredMode,
              fallbackUsed,
              fallbackReason,
              status: "insufficient_data",
              category: "insufficient_data",
              summary:
                "No settled payments exist per provider in the selected period to compare provider success rates.",
              sections: [],
              evidenceFactIds: ["payments.total_count"],
              recommendationIds: ["collect_more_history"],
            },
            currentTime,
          );
        }
        const top = ranked[0]!;
        const evidenceIds = ranked.flatMap((row) => [
          `providers.${row.provider}.success_rate`,
          `providers.${row.provider}.gross_revenue`,
        ]);
        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status: "answered",
            category: "provider_performance",
            summary: `${top.provider} has the highest observed success rate at ${top.successRate?.toFixed(2)}% across ${top.successfulPayments + top.failedPayments} settled payments (${formatUsdMinor(top.grossRevenueMinor)} gross revenue).`,
            sections: ranked.slice(0, 4).map((row) => ({
              title: row.provider,
              statement: `Success rate: ${row.successRate?.toFixed(2)}% (${row.successfulPayments} succeeded, ${row.failedPayments} failed, ${row.pendingPayments} pending); gross revenue: ${formatUsdMinor(row.grossRevenueMinor)}.`,
              factIds: [
                `providers.${row.provider}.success_rate`,
                `providers.${row.provider}.gross_revenue`,
              ],
            })),
            evidenceFactIds: evidenceIds,
            recommendationIds:
              ranked.length >= 2 ? ["compare_provider_failures"] : ["no_immediate_action"],
          },
          currentTime,
        );
      }

      case "pending_payments":
        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status: "answered",
            category: "pending_activity",
            summary: `There are ${a.pendingPayments} pending or processing payments created in this window totaling ${formatUsdMinor(a.outstandingPendingVolumeMinor)} in outstanding volume.`,
            sections: [
              {
                title: "Pending queue metrics",
                statement: `${a.pendingPayments} pending/processing out of ${a.totalPayments} total payments; ${a.pendingFeePayments} succeeded payments also await processing fee settlement.`,
                factIds: [
                  "payments.pending_count",
                  "payments.pending_volume",
                  "fees.pending_count",
                ],
              },
            ],
            evidenceFactIds: [
              "payments.pending_count",
              "payments.pending_volume",
              "payments.total_count",
              "fees.pending_count",
            ],
            recommendationIds:
              a.pendingPayments > 0 ? ["review_pending_payments"] : ["no_immediate_action"],
          },
          currentTime,
        );

      case "processing_fees":
        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status: "answered",
            category: "fee_analysis",
            summary: `Known processing fees total ${formatUsdMinor(a.knownFeesMinor)} on ${formatUsdMinor(a.grossRevenueMinor)} gross revenue, yielding ${formatUsdMinor(a.netRevenueMinor)} net revenue (${a.pendingFeePayments} succeeded payments have pending fees).`,
            sections: [
              {
                title: "Fee completeness",
                statement: a.netRevenueComplete
                  ? "All succeeded payments in the selected window have finalized or not-applicable fees."
                  : `${a.pendingFeePayments} succeeded payments still have feeStatus='pending' and are excluded from known net revenue until settled.`,
                factIds: ["fees.known_current", "fees.pending_count", "revenue.net_current"],
              },
            ],
            evidenceFactIds: [
              "fees.known_current",
              "fees.pending_count",
              "revenue.net_current",
              "revenue.current",
            ],
            recommendationIds:
              a.pendingFeePayments > 0 ? ["review_fee_reconciliation"] : ["no_immediate_action"],
          },
          currentTime,
        );

      case "anomalies":
        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status: context.anomalies.every((x) => x.status === "insufficient_history")
              ? "insufficient_data"
              : "answered",
            category: "anomaly_review",
            summary: context.anomalies
              .map((item) => `${item.metric}: ${item.explanation}`)
              .join(" "),
            sections: context.anomalies.map((item) => ({
              title:
                item.metric === "daily_gross_revenue"
                  ? "Daily revenue baseline"
                  : "Daily volume baseline",
              statement: item.explanation,
              factIds: [
                item.metric === "daily_gross_revenue"
                  ? "anomaly.daily_revenue"
                  : "anomaly.daily_volume",
              ],
            })),
            evidenceFactIds: ["anomaly.daily_revenue", "anomaly.daily_volume"],
            recommendationIds: context.anomalies.some((x) => x.status === "unusual_activity")
              ? ["review_volume_spike"]
              : context.anomalies.every((x) => x.status === "insufficient_history")
                ? ["collect_more_history"]
                : ["no_immediate_action"],
          },
          currentTime,
        );

      case "crypto_investigations":
      case "next_actions": {
        const recs =
          context.insights.length > 0
            ? context.insights.map((item) => item.recommendationId)
            : (["no_immediate_action"] as InsightsRecommendationId[]);
        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status: "answered",
            category: "investigation_summary",
            summary:
              a.investigationRequiredCryptoCount > 0 || context.insights.length > 0
                ? `${a.investigationRequiredCryptoCount} crypto payment(s) are flagged investigation_required and ${context.insights.length} deterministic insight(s) were detected for review.`
                : `0 crypto payments require investigation and no threshold alerts fired in the selected window.`,
            sections: [
              {
                title: "Investigation and pending checks",
                statement: `Crypto investigation_required count: ${a.investigationRequiredCryptoCount}. Pending payments: ${a.pendingPayments}. Pending fee settlements: ${a.pendingFeePayments}.`,
                factIds: [
                  "reconciliation.investigation_count",
                  "payments.pending_count",
                  "fees.pending_count",
                ],
              },
            ],
            evidenceFactIds: [
              "reconciliation.investigation_count",
              "payments.pending_count",
              "fees.pending_count",
            ],
            recommendationIds: recs,
          },
          currentTime,
        );
      }

      case "success_rate":
        return buildRulesResponse(
          context,
          {
            configuredMode,
            fallbackUsed,
            fallbackReason,
            status: a.successRate === null ? "insufficient_data" : "answered",
            category: "provider_performance",
            summary:
              a.successRate === null
                ? "Success rate is unavailable because there are 0 settled (succeeded or failed) payments in the selected period."
                : `Payment success rate is ${a.successRate.toFixed(2)}% (${a.successfulPayments} succeeded vs ${a.failedPayments} failed; failure rate ${a.failureRate?.toFixed(2) ?? "0.00"}%).`,
            sections: [
              {
                title: "Period comparison",
                statement:
                  a.changes.successRateChangePp === null
                    ? "Percentage-point comparison is unavailable because the current or previous period lacks settled payments."
                    : `Success rate shifted by ${a.changes.successRateChangePp >= 0 ? "+" : ""}${a.changes.successRateChangePp.toFixed(2)} percentage points compared with the preceding period (${a.previousPeriod.successRate?.toFixed(2) ?? "n/a"}%).`,
                factIds: [
                  "payments.success_rate",
                  "payments.failure_rate",
                  "payments.success_rate.change_pp",
                ],
              },
            ],
            evidenceFactIds: [
              "payments.success_rate",
              "payments.failure_rate",
              "payments.success_rate.change_pp",
              "payments.successful_count",
              "payments.failed_count",
            ],
            recommendationIds:
              a.failureRate !== null && a.failureRate >= 25
                ? ["compare_provider_failures"]
                : ["no_immediate_action"],
          },
          currentTime,
        );

      case "general_summary":
      default:
        return this.buildOverview(context, configuredMode, fallbackUsed, fallbackReason);
    }
  }
}
