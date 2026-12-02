import {
  financialClaimIdSchema,
  type FinancialClaimId,
  type FinancialContextSnapshot,
  type InsightsNarrativeResponse,
} from "@flowledger/shared";
import { formatSignedUsdMinor, formatUsdMinor } from "../facts.js";
import type { AnsweredNarrativeCategory } from "./question-classifier.js";

export interface RenderedClaimSection {
  title: string;
  statement: string;
  summaryFragment: string;
  factIds: string[];
}

export interface ClaimDefinition {
  id: FinancialClaimId;
  description: string;
  isSupported: (context: FinancialContextSnapshot) => boolean;
  render: (context: FinancialContextSnapshot) => RenderedClaimSection;
}

function comparableProviders(context: FinancialContextSnapshot) {
  return context.analysis.providerBreakdown
    .filter(
      (item) => item.successRate !== null && item.successfulPayments + item.failedPayments > 0,
    )
    .sort((left, right) => {
      const rateDiff = (right.successRate ?? -1) - (left.successRate ?? -1);
      if (rateDiff !== 0) return rateDiff;
      return right.successfulPayments - left.successfulPayments;
    });
}

function existingFacts(context: FinancialContextSnapshot, ids: readonly string[]): string[] {
  const valid = new Set(context.facts.map((fact) => fact.id));
  return ids.filter((id) => valid.has(id));
}

export const FINANCIAL_CLAIM_REGISTRY: Record<FinancialClaimId, ClaimDefinition> = {
  dataset_empty: {
    id: "dataset_empty",
    description: "No payments were recorded in the selected or prior comparison period.",
    isSupported: (context) => context.analysis.isEmptyDataset,
    render: (context) => ({
      title: "Empty analysis period",
      statement:
        "No payments were recorded in the selected UTC period or the immediately preceding comparison period.",
      summaryFragment: "No recorded payments exist in the selected or prior comparison period.",
      factIds: existingFacts(context, ["revenue.current", "payments.total_count"]),
    }),
  },

  revenue_recorded: {
    id: "revenue_recorded",
    description: "Summarizes exact gross USD revenue and total created payments.",
    isSupported: (context) => !context.analysis.isEmptyDataset,
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Recorded USD revenue",
        statement: `Gross successful revenue totaled ${formatUsdMinor(a.grossRevenueMinor)} across ${a.successfulPayments} succeeded payment(s) (${a.totalPayments} total created in the ${a.interval.durationDays}-day UTC window).`,
        summaryFragment: `Gross USD revenue totaled ${formatUsdMinor(a.grossRevenueMinor)} across ${a.totalPayments} payment(s) (${a.successfulPayments} succeeded).`,
        factIds: existingFacts(context, [
          "revenue.current",
          "payments.total_count",
          "payments.successful_count",
          "payments.average_value",
        ]),
      };
    },
  },

  revenue_increased: {
    id: "revenue_increased",
    description: "Gross revenue increased compared with a non-zero preceding comparison period.",
    isSupported: (context) => {
      const a = context.analysis;
      return (
        !a.isEmptyDataset &&
        BigInt(a.previousPeriod.grossRevenueMinor) > 0n &&
        BigInt(a.changes.grossRevenueDeltaMinor) > 0n &&
        a.changes.grossRevenueChangePercent !== null
      );
    },
    render: (context) => {
      const a = context.analysis;
      const pct = a.changes.grossRevenueChangePercent!;
      return {
        title: "Revenue increase vs prior period",
        statement: `Gross revenue rose by +${pct.toFixed(2)}% (${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)}), from ${formatUsdMinor(a.previousPeriod.grossRevenueMinor)} in the prior period to ${formatUsdMinor(a.grossRevenueMinor)}. This reflects recorded totals only and does not establish an external business cause.`,
        summaryFragment: `Gross revenue increased by +${pct.toFixed(2)}% (${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)}) vs the prior period.`,
        factIds: existingFacts(context, ["revenue.current", "revenue.previous", "revenue.change"]),
      };
    },
  },

  revenue_decreased: {
    id: "revenue_decreased",
    description: "Gross revenue decreased compared with a non-zero preceding comparison period.",
    isSupported: (context) => {
      const a = context.analysis;
      return (
        !a.isEmptyDataset &&
        BigInt(a.previousPeriod.grossRevenueMinor) > 0n &&
        BigInt(a.changes.grossRevenueDeltaMinor) < 0n &&
        a.changes.grossRevenueChangePercent !== null
      );
    },
    render: (context) => {
      const a = context.analysis;
      const pct = a.changes.grossRevenueChangePercent!;
      return {
        title: "Revenue decrease vs prior period",
        statement: `Gross revenue fell by ${pct.toFixed(2)}% (${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)}), from ${formatUsdMinor(a.previousPeriod.grossRevenueMinor)} in the prior period to ${formatUsdMinor(a.grossRevenueMinor)}. Recorded metrics show the change magnitude but not its underlying external cause.`,
        summaryFragment: `Gross revenue decreased by ${pct.toFixed(2)}% (${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)}) vs the prior period.`,
        factIds: existingFacts(context, ["revenue.current", "revenue.previous", "revenue.change"]),
      };
    },
  },

  revenue_unchanged: {
    id: "revenue_unchanged",
    description: "Gross revenue matched the non-zero preceding comparison period exactly.",
    isSupported: (context) => {
      const a = context.analysis;
      return (
        !a.isEmptyDataset &&
        BigInt(a.previousPeriod.grossRevenueMinor) > 0n &&
        BigInt(a.changes.grossRevenueDeltaMinor) === 0n
      );
    },
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Revenue unchanged vs prior period",
        statement: `Gross revenue was unchanged at ${formatUsdMinor(a.grossRevenueMinor)} compared with ${formatUsdMinor(a.previousPeriod.grossRevenueMinor)} in the preceding period (0.00% change).`,
        summaryFragment: `Gross revenue matched the prior period at ${formatUsdMinor(a.grossRevenueMinor)} (0.00% change).`,
        factIds: existingFacts(context, ["revenue.current", "revenue.previous", "revenue.change"]),
      };
    },
  },

  revenue_prior_zero_baseline: {
    id: "revenue_prior_zero_baseline",
    description:
      "Preceding comparison period recorded $0.00 gross revenue, so relative percentage growth is unavailable.",
    isSupported: (context) =>
      !context.analysis.isEmptyDataset &&
      BigInt(context.analysis.previousPeriod.grossRevenueMinor) === 0n,
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Zero prior-period revenue baseline",
        statement: `Preceding-period gross revenue was $0.00, so relative percentage revenue change is unavailable; absolute change is ${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)} (current ${formatUsdMinor(a.grossRevenueMinor)}).`,
        summaryFragment: `Prior-period revenue was $0.00, so relative percentage growth is unavailable (${formatSignedUsdMinor(a.changes.grossRevenueDeltaMinor)} absolute difference).`,
        factIds: existingFacts(context, ["revenue.current", "revenue.previous", "revenue.change"]),
      };
    },
  },

  net_revenue_complete: {
    id: "net_revenue_complete",
    description: "All succeeded payments have known fees; net revenue is complete.",
    isSupported: (context) =>
      !context.analysis.isEmptyDataset &&
      context.analysis.netRevenueComplete &&
      context.analysis.pendingFeePayments === 0,
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Complete net revenue",
        statement: `Net revenue is ${formatUsdMinor(a.netRevenueMinor)} after ${formatUsdMinor(a.knownFeesMinor)} in known processing fees, with 0 succeeded payments awaiting fee settlement.`,
        summaryFragment: `Net revenue is ${formatUsdMinor(a.netRevenueMinor)} after ${formatUsdMinor(a.knownFeesMinor)} in known fees (all settled fees known).`,
        factIds: existingFacts(context, [
          "revenue.net_current",
          "fees.known_current",
          "fees.pending_count",
        ]),
      };
    },
  },

  net_revenue_incomplete_pending_fees: {
    id: "net_revenue_incomplete_pending_fees",
    description: "One or more succeeded payments have pending fees; net revenue is incomplete.",
    isSupported: (context) =>
      !context.analysis.isEmptyDataset &&
      (!context.analysis.netRevenueComplete || context.analysis.pendingFeePayments > 0),
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Incomplete net revenue (pending fees)",
        statement: `Current net revenue of ${formatUsdMinor(a.netRevenueMinor)} reflects ${formatUsdMinor(a.knownFeesMinor)} in known fees only; ${a.pendingFeePayments} succeeded payment(s) still have pending fee settlements, so net revenue is not yet final.`,
        summaryFragment: `Net revenue (${formatUsdMinor(a.netRevenueMinor)}) is incomplete because ${a.pendingFeePayments} succeeded payment(s) still have pending processing fees.`,
        factIds: existingFacts(context, [
          "revenue.net_current",
          "fees.known_current",
          "fees.pending_count",
        ]),
      };
    },
  },

  fees_recorded: {
    id: "fees_recorded",
    description: "Reports known processing fees recorded in the selected window.",
    isSupported: (context) => !context.analysis.isEmptyDataset,
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Known processing fees",
        statement: `Known processing fees total ${formatUsdMinor(a.knownFeesMinor)} on ${formatUsdMinor(a.grossRevenueMinor)} in gross revenue (${a.pendingFeePayments} succeeded payment(s) with pending fees).`,
        summaryFragment: `Known processing fees total ${formatUsdMinor(a.knownFeesMinor)} (${a.pendingFeePayments} succeeded payment(s) with pending fees).`,
        factIds: existingFacts(context, [
          "fees.known_current",
          "fees.pending_count",
          "revenue.current",
          "revenue.net_current",
        ]),
      };
    },
  },

  fees_pending_accumulation: {
    id: "fees_pending_accumulation",
    description: "Succeeded payments are still awaiting processing fee reconciliation.",
    isSupported: (context) => context.analysis.pendingFeePayments > 0,
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Pending fee reconciliation",
        statement: `${a.pendingFeePayments} succeeded payment(s) still have pending processing fee entries; allow fee synchronization to finish before treating net totals as complete.`,
        summaryFragment: `${a.pendingFeePayments} succeeded payment(s) await processing fee reconciliation.`,
        factIds: existingFacts(context, ["fees.pending_count", "revenue.net_current"]),
      };
    },
  },

  success_rate_recorded: {
    id: "success_rate_recorded",
    description: "Reports observed payment success and failure rates across settled payments.",
    isSupported: (context) =>
      !context.analysis.isEmptyDataset && context.analysis.successRate !== null,
    render: (context) => {
      const a = context.analysis;
      const pp =
        a.changes.successRateChangePp === null
          ? "prior-period comparison unavailable"
          : `${a.changes.successRateChangePp >= 0 ? "+" : ""}${a.changes.successRateChangePp.toFixed(2)} percentage points vs prior period`;
      return {
        title: "Payment execution rate",
        statement: `Observed success rate is ${a.successRate!.toFixed(2)}% (${a.successfulPayments} succeeded, ${a.failedPayments} failed; ${pp}).`,
        summaryFragment: `Payment success rate is ${a.successRate!.toFixed(2)}% across ${a.successfulPayments + a.failedPayments} settled payment(s).`,
        factIds: existingFacts(context, [
          "payments.success_rate",
          "payments.failure_rate",
          "payments.successful_count",
          "payments.failed_count",
          "payments.success_rate.change_pp",
        ]),
      };
    },
  },

  success_rate_unavailable: {
    id: "success_rate_unavailable",
    description: "No succeeded or failed payments settled in the window, so success rate is null.",
    isSupported: (context) => context.analysis.successRate === null,
    render: (context) => ({
      title: "Success rate unavailable",
      statement:
        "Payment success rate is unavailable because zero payments reached succeeded or failed status in the selected window.",
      summaryFragment: "Payment success rate is unavailable (zero settled payments).",
      factIds: existingFacts(context, ["payments.success_rate", "payments.total_count"]),
    }),
  },

  success_rate_deteriorated: {
    id: "success_rate_deteriorated",
    description: "Payment success rate dropped by at least 5 percentage points vs prior period.",
    isSupported: (context) => {
      const a = context.analysis;
      return (
        a.changes.successRateChangePp !== null &&
        a.changes.successRateChangePp <= -5 &&
        a.successfulPayments + a.failedPayments >= 3
      );
    },
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Success-rate deterioration",
        statement: `Observed payment success rate decreased by ${Math.abs(a.changes.successRateChangePp!).toFixed(2)} percentage points (from ${a.previousPeriod.successRate!.toFixed(2)}% to ${a.successRate!.toFixed(2)}%).`,
        summaryFragment: `Payment success rate dropped by ${Math.abs(a.changes.successRateChangePp!).toFixed(2)} percentage points.`,
        factIds: existingFacts(context, [
          "payments.success_rate",
          "payments.success_rate.change_pp",
          "payments.failed_count",
        ]),
      };
    },
  },

  failure_concentration_high: {
    id: "failure_concentration_high",
    description: "Failure rate reached >= 25% across at least 3 settled payments.",
    isSupported: (context) => {
      const a = context.analysis;
      return (
        a.failureRate !== null &&
        a.failureRate >= 25 &&
        a.successfulPayments + a.failedPayments >= 3
      );
    },
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Elevated failure concentration",
        statement: `${a.failedPayments} of ${a.successfulPayments + a.failedPayments} settled payments failed (${a.failureRate!.toFixed(2)}% failure rate).`,
        summaryFragment: `Failure concentration is elevated at ${a.failureRate!.toFixed(2)}% (${a.failedPayments} failed).`,
        factIds: existingFacts(context, [
          "payments.failure_rate",
          "payments.failed_count",
          "payments.successful_count",
        ]),
      };
    },
  },

  provider_comparison_available: {
    id: "provider_comparison_available",
    description: "At least two payment providers have settled observations to compare.",
    isSupported: (context) => comparableProviders(context).length >= 2,
    render: (context) => {
      const ranked = comparableProviders(context);
      const top = ranked[0]!;
      const runnerUp = ranked[1]!;
      return {
        title: "Observed provider comparison",
        statement: `${top.provider} has the highest observed success rate at ${top.successRate!.toFixed(2)}% (${top.successfulPayments} succeeded, ${top.failedPayments} failed, ${formatUsdMinor(top.grossRevenueMinor)} gross) compared with ${runnerUp.provider} at ${runnerUp.successRate!.toFixed(2)}% (${runnerUp.successfulPayments} succeeded, ${runnerUp.failedPayments} failed). Observed differences reflect recorded cohorts only.`,
        summaryFragment: `${top.provider} leads observed success rate at ${top.successRate!.toFixed(2)}% vs ${runnerUp.provider} at ${runnerUp.successRate!.toFixed(2)}%.`,
        factIds: existingFacts(context, [
          `providers.${top.provider}.success_rate`,
          `providers.${top.provider}.gross_revenue`,
          `providers.${runnerUp.provider}.success_rate`,
          `providers.${runnerUp.provider}.gross_revenue`,
        ]),
      };
    },
  },

  provider_comparison_insufficient: {
    id: "provider_comparison_insufficient",
    description: "Fewer than two providers have settled payments for cross-provider comparison.",
    isSupported: (context) => comparableProviders(context).length < 2,
    render: (context) => {
      const ranked = comparableProviders(context);
      if (ranked.length === 1) {
        const only = ranked[0]!;
        return {
          title: "Single-provider cohort only",
          statement: `Only ${only.provider} has settled payments in this window (${only.successRate!.toFixed(2)}% success rate across ${only.successfulPayments + only.failedPayments} settled payments), so cross-provider comparison is not available.`,
          summaryFragment: `Only ${only.provider} has settled payments (${only.successRate!.toFixed(2)}% success rate); multi-provider comparison is unavailable.`,
          factIds: existingFacts(context, [
            `providers.${only.provider}.success_rate`,
            `providers.${only.provider}.gross_revenue`,
            "payments.success_rate",
          ]),
        };
      }
      return {
        title: "No settled provider cohort",
        statement:
          "No payment provider has settled payments in this window, so provider success rates cannot be compared.",
        summaryFragment: "No provider has settled payments in this window to compare.",
        factIds: existingFacts(context, ["payments.total_count", "payments.success_rate"]),
      };
    },
  },

  pending_payments_present: {
    id: "pending_payments_present",
    description: "One or more created payments remain in pending or processing status.",
    isSupported: (context) => context.analysis.pendingPayments > 0,
    render: (context) => {
      const a = context.analysis;
      return {
        title: "Pending and processing payments",
        statement: `${a.pendingPayments} payment(s) created in this window remain pending or processing, representing ${formatUsdMinor(a.outstandingPendingVolumeMinor)} in unsettled volume.`,
        summaryFragment: `${a.pendingPayments} payment(s) remain pending or processing (${formatUsdMinor(a.outstandingPendingVolumeMinor)} unsettled volume).`,
        factIds: existingFacts(context, [
          "payments.pending_count",
          "payments.pending_volume",
          "payments.total_count",
        ]),
      };
    },
  },

  pending_payments_none: {
    id: "pending_payments_none",
    description: "Zero payments in the selected window remain pending or processing.",
    isSupported: (context) =>
      !context.analysis.isEmptyDataset && context.analysis.pendingPayments === 0,
    render: (context) => ({
      title: "No pending payments",
      statement:
        "Zero payments created in the selected UTC window remain in pending or processing status ($0.00 outstanding).",
      summaryFragment: "Zero payments remain pending or processing in this window.",
      factIds: existingFacts(context, [
        "payments.pending_count",
        "payments.pending_volume",
        "payments.total_count",
      ]),
    }),
  },

  anomaly_revenue_unusual: {
    id: "anomaly_revenue_unusual",
    description: "Rolling Median/MAD heuristic flagged an unusual daily gross revenue observation.",
    isSupported: (context) =>
      context.anomalies.some(
        (item) => item.metric === "daily_gross_revenue" && item.status === "unusual_activity",
      ),
    render: (context) => {
      const item = context.anomalies.find((x) => x.metric === "daily_gross_revenue")!;
      return {
        title: "Unusual daily revenue observation",
        statement: `${item.explanation} This is a statistical baseline deviation only and does not confirm fraud.`,
        summaryFragment: `Unusual daily gross revenue activity was flagged on ${item.evaluatedDate ?? "the evaluated UTC day"} (statistical deviation only, not confirmed fraud).`,
        factIds: existingFacts(context, ["anomaly.daily_revenue", "revenue.current"]),
      };
    },
  },

  anomaly_volume_unusual: {
    id: "anomaly_volume_unusual",
    description: "Rolling Median/MAD heuristic flagged an unusual daily payment count observation.",
    isSupported: (context) =>
      context.anomalies.some(
        (item) => item.metric === "daily_payment_volume" && item.status === "unusual_activity",
      ),
    render: (context) => {
      const item = context.anomalies.find((x) => x.metric === "daily_payment_volume")!;
      return {
        title: "Unusual daily volume observation",
        statement: `${item.explanation} This is a statistical baseline deviation only and does not confirm fraud.`,
        summaryFragment: `Unusual daily payment volume was flagged on ${item.evaluatedDate ?? "the evaluated UTC day"} (statistical deviation only, not confirmed fraud).`,
        factIds: existingFacts(context, ["anomaly.daily_volume", "payments.total_count"]),
      };
    },
  },

  anomaly_normal_baseline: {
    id: "anomaly_normal_baseline",
    description:
      "Both daily anomaly series have valid non-zero baselines and stayed within the demo MAD threshold.",
    isSupported: (context) =>
      context.anomalies.length > 0 && context.anomalies.every((item) => item.status === "normal"),
    render: (context) => ({
      title: "Within rolling anomaly baseline",
      statement:
        "Both daily gross revenue and daily payment volume have sufficient rolling history with non-zero dispersion and stayed within the documented Median/MAD threshold.",
      summaryFragment:
        "Daily revenue and volume observations stayed within the rolling Median/MAD baseline.",
      factIds: existingFacts(context, ["anomaly.daily_revenue", "anomaly.daily_volume"]),
    }),
  },

  anomaly_insufficient_history: {
    id: "anomaly_insufficient_history",
    description: "Fewer than 7 prior UTC days of operating history exist for anomaly scoring.",
    isSupported: (context) =>
      context.anomalies.some((item) => item.status === "insufficient_history"),
    render: (context) => ({
      title: "Insufficient history for anomaly scoring",
      statement:
        "Fewer than 7 prior UTC days of operating history exist before the evaluated day, so rolling Median/MAD anomaly scoring is unavailable and cannot be treated as evidence of normal activity.",
      summaryFragment:
        "Anomaly scoring is unavailable due to insufficient prior history (< 7 UTC days); this does not confirm normal activity.",
      factIds: existingFacts(context, ["anomaly.daily_revenue", "anomaly.daily_volume"]),
    }),
  },

  anomaly_zero_variance: {
    id: "anomaly_zero_variance",
    description: "Rolling baseline has zero dispersion (MAD = 0), so a MAD z-score is undefined.",
    isSupported: (context) => context.anomalies.some((item) => item.status === "zero_variance"),
    render: (context) => ({
      title: "Zero-variance anomaly baseline (MAD = 0)",
      statement:
        "The rolling baseline has zero dispersion (MAD = 0), so a modified z-score is undefined. Zero baseline dispersion is a statistical limitation and does not imply stable business performance.",
      summaryFragment:
        "Rolling anomaly baseline has zero dispersion (MAD = 0), so a MAD z-score is undefined (not evidence of stable performance).",
      factIds: existingFacts(context, ["anomaly.daily_revenue", "anomaly.daily_volume"]),
    }),
  },

  crypto_investigations_present: {
    id: "crypto_investigations_present",
    description: "One or more local crypto payments require manual reconciliation investigation.",
    isSupported: (context) => context.analysis.investigationRequiredCryptoCount > 0,
    render: (context) => ({
      title: "Crypto payments requiring investigation",
      statement: `${context.analysis.investigationRequiredCryptoCount} local crypto payment(s) are flagged investigation_required and need manual on-chain reconciliation review.`,
      summaryFragment: `${context.analysis.investigationRequiredCryptoCount} local crypto payment(s) are flagged investigation_required.`,
      factIds: existingFacts(context, ["reconciliation.investigation_count"]),
    }),
  },

  crypto_investigations_none: {
    id: "crypto_investigations_none",
    description: "Zero local crypto payments are flagged investigation_required.",
    isSupported: (context) =>
      !context.analysis.isEmptyDataset && context.analysis.investigationRequiredCryptoCount === 0,
    render: (context) => ({
      title: "No crypto investigation flags",
      statement:
        "Zero local crypto payments are currently flagged investigation_required in the selected UTC window.",
      summaryFragment: "Zero crypto payments are flagged investigation_required in this window.",
      factIds: existingFacts(context, ["reconciliation.investigation_count"]),
    }),
  },
};

export const ALL_FINANCIAL_CLAIM_IDS: readonly FinancialClaimId[] = financialClaimIdSchema.options;

export function isClaimSupported(
  claimId: FinancialClaimId,
  context: FinancialContextSnapshot,
): boolean {
  return FINANCIAL_CLAIM_REGISTRY[claimId].isSupported(context);
}

export function listSupportedClaims(context: FinancialContextSnapshot): FinancialClaimId[] {
  return ALL_FINANCIAL_CLAIM_IDS.filter((id) => isClaimSupported(id, context));
}

export function candidateClaimsForCategory(
  category: AnsweredNarrativeCategory | "overview",
): readonly FinancialClaimId[] {
  switch (category) {
    case "revenue_change":
      return [
        "revenue_recorded",
        "revenue_increased",
        "revenue_decreased",
        "revenue_unchanged",
        "revenue_prior_zero_baseline",
        "success_rate_recorded",
        "success_rate_deteriorated",
      ];
    case "provider_performance":
      return [
        "provider_comparison_available",
        "provider_comparison_insufficient",
        "success_rate_recorded",
        "success_rate_unavailable",
        "success_rate_deteriorated",
        "failure_concentration_high",
      ];
    case "pending_activity":
      return [
        "pending_payments_present",
        "pending_payments_none",
        "fees_pending_accumulation",
        "revenue_recorded",
      ];
    case "fee_analysis":
      return [
        "fees_recorded",
        "net_revenue_complete",
        "net_revenue_incomplete_pending_fees",
        "fees_pending_accumulation",
        "revenue_recorded",
      ];
    case "anomaly_review":
      return [
        "anomaly_revenue_unusual",
        "anomaly_volume_unusual",
        "anomaly_normal_baseline",
        "anomaly_insufficient_history",
        "anomaly_zero_variance",
        "revenue_recorded",
      ];
    case "investigation_summary":
      return [
        "crypto_investigations_present",
        "crypto_investigations_none",
        "pending_payments_present",
        "pending_payments_none",
        "fees_pending_accumulation",
        "failure_concentration_high",
        "success_rate_deteriorated",
      ];
    case "revenue_overview":
      return [
        "revenue_recorded",
        "revenue_increased",
        "revenue_decreased",
        "revenue_unchanged",
        "revenue_prior_zero_baseline",
        "net_revenue_complete",
        "net_revenue_incomplete_pending_fees",
        "fees_recorded",
        "success_rate_recorded",
        "success_rate_unavailable",
        "failure_concentration_high",
        "pending_payments_present",
        "pending_payments_none",
        "crypto_investigations_present",
      ];
    case "overview":
      return ALL_FINANCIAL_CLAIM_IDS;
  }
}

export function renderValidatedClaims(
  claimIds: readonly FinancialClaimId[],
  context: FinancialContextSnapshot,
): {
  summary: string;
  sections: InsightsNarrativeResponse["sections"];
  factIds: string[];
} {
  const uniqueClaims = Array.from(new Set(claimIds));
  const rendered = uniqueClaims.map((id) => FINANCIAL_CLAIM_REGISTRY[id].render(context));
  const summary = rendered
    .slice(0, 3)
    .map((item) => item.summaryFragment)
    .join(" ");
  const sections: InsightsNarrativeResponse["sections"] = rendered.slice(0, 6).map((item) => ({
    title: item.title,
    statement: item.statement,
    factIds: item.factIds,
  }));
  const factIds = Array.from(new Set(rendered.flatMap((item) => item.factIds)));
  return { summary, sections, factIds };
}

export function allowsInsufficientDataAnswer(
  context: FinancialContextSnapshot,
  category: AnsweredNarrativeCategory,
): boolean {
  const a = context.analysis;
  if (a.isEmptyDataset) return true;
  switch (category) {
    case "revenue_change":
      return BigInt(a.previousPeriod.grossRevenueMinor) === 0n;
    case "provider_performance":
      return a.successRate === null || comparableProviders(context).length < 2;
    case "anomaly_review":
      return context.anomalies.some(
        (item) => item.status === "insufficient_history" || item.status === "zero_variance",
      );
    case "fee_analysis":
      return !a.netRevenueComplete || a.pendingFeePayments > 0;
    default:
      return false;
  }
}
