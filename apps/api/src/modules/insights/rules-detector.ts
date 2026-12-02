import type {
  AnomalyDetectionResult,
  DetectedInsight,
  FinancialAnalysisSummary,
} from "@flowledger/shared";
import { formatUsdMinor } from "./facts.js";

export const INSIGHT_THRESHOLDS = {
  materialRevenueChangePercent: 25,
  materialRevenueMinBaselineMinor: 10_000n, // $100.00 demo threshold
  successRateDropPp: 10,
  minSettledPaymentsForRate: 3,
  failureConcentrationPercent: 25,
  pendingPaymentCountThreshold: 3,
  pendingPaymentSharePercent: 30,
  minPaymentsForPendingShare: 4,
  providerGapPp: 15,
  minSettledPerProvider: 2,
} as const;

export function detectFinancialInsights(
  analysis: FinancialAnalysisSummary,
  anomalies: readonly AnomalyDetectionResult[],
): DetectedInsight[] {
  const insights: DetectedInsight[] = [];
  const currentGross = BigInt(analysis.grossRevenueMinor);
  const previousGross = BigInt(analysis.previousPeriod.grossRevenueMinor);
  const revenuePct = analysis.changes.grossRevenueChangePercent;

  if (
    revenuePct !== null &&
    previousGross >= INSIGHT_THRESHOLDS.materialRevenueMinBaselineMinor &&
    revenuePct >= INSIGHT_THRESHOLDS.materialRevenueChangePercent &&
    currentGross >= INSIGHT_THRESHOLDS.materialRevenueMinBaselineMinor
  ) {
    insights.push({
      id: "insight.material_revenue_increase",
      type: "material_revenue_increase",
      severity: "info",
      title: `Gross revenue increased by ${revenuePct.toFixed(1)}%`,
      explanation: `Succeeded gross revenue rose from ${formatUsdMinor(analysis.previousPeriod.grossRevenueMinor)} to ${formatUsdMinor(analysis.grossRevenueMinor)} across ${analysis.successfulPayments} successful created payments in the selected window.`,
      detectionRule: `Demo threshold: relative revenue increase >= ${INSIGHT_THRESHOLDS.materialRevenueChangePercent}% from at least ${formatUsdMinor(INSIGHT_THRESHOLDS.materialRevenueMinBaselineMinor.toString())} prior revenue.`,
      suggestedAction:
        "Confirm which payment methods or payment links drove the higher volume and verify settlement timing.",
      recommendationId: "review_revenue_drivers",
      factIds: ["revenue.current", "revenue.previous", "revenue.change", "payments.total_count"],
      uncertaintyNote:
        "Observed period comparison only; causal drivers outside recorded payment metadata are not inferred.",
    });
  } else if (
    revenuePct !== null &&
    previousGross >= INSIGHT_THRESHOLDS.materialRevenueMinBaselineMinor &&
    revenuePct <= -INSIGHT_THRESHOLDS.materialRevenueChangePercent
  ) {
    insights.push({
      id: "insight.material_revenue_decrease",
      type: "material_revenue_decrease",
      severity: "warning",
      title: `Gross revenue decreased by ${Math.abs(revenuePct).toFixed(1)}%`,
      explanation: `Succeeded gross revenue declined from ${formatUsdMinor(analysis.previousPeriod.grossRevenueMinor)} to ${formatUsdMinor(analysis.grossRevenueMinor)}.`,
      detectionRule: `Demo threshold: relative revenue decrease >= ${INSIGHT_THRESHOLDS.materialRevenueChangePercent}% from at least ${formatUsdMinor(INSIGHT_THRESHOLDS.materialRevenueMinBaselineMinor.toString())} prior revenue.`,
      suggestedAction:
        "Check whether checkout volume fell or whether failed/pending payments explain the decline.",
      recommendationId: "review_revenue_drivers",
      factIds: ["revenue.current", "revenue.previous", "revenue.change", "payments.total_count"],
      uncertaintyNote:
        "This heuristic threshold is for demo prioritization, not a universal business benchmark.",
    });
  }

  const settledCurrent = analysis.successfulPayments + analysis.failedPayments;
  if (
    settledCurrent >= INSIGHT_THRESHOLDS.minSettledPaymentsForRate &&
    analysis.changes.successRateChangePp !== null &&
    analysis.changes.successRateChangePp <= -INSIGHT_THRESHOLDS.successRateDropPp
  ) {
    insights.push({
      id: "insight.success_rate_deterioration",
      type: "success_rate_deterioration",
      severity: "warning",
      title: `Payment success rate fell by ${Math.abs(analysis.changes.successRateChangePp).toFixed(1)} pp`,
      explanation: `Current payment success rate is ${analysis.successRate?.toFixed(2) ?? "n/a"}%, down ${Math.abs(analysis.changes.successRateChangePp).toFixed(2)} percentage points from ${analysis.previousPeriod.successRate?.toFixed(2) ?? "n/a"}% in the previous period.`,
      detectionRule: `Demo threshold: success-rate decline >= ${INSIGHT_THRESHOLDS.successRateDropPp} percentage points with at least ${INSIGHT_THRESHOLDS.minSettledPaymentsForRate} settled payments.`,
      suggestedAction:
        "Compare provider-level success rates and inspect failed transactions in Transactions.",
      recommendationId: "compare_provider_failures",
      factIds: [
        "payments.success_rate",
        "payments.success_rate.change_pp",
        "payments.successful_count",
        "payments.failed_count",
      ],
      uncertaintyNote: null,
    });
  }

  if (
    settledCurrent >= INSIGHT_THRESHOLDS.minSettledPaymentsForRate &&
    analysis.failureRate !== null &&
    analysis.failureRate >= INSIGHT_THRESHOLDS.failureConcentrationPercent
  ) {
    insights.push({
      id: "insight.failure_concentration",
      type: "failure_concentration",
      severity: "warning",
      title: `High failure concentration (${analysis.failureRate.toFixed(1)}%)`,
      explanation: `${analysis.failedPayments} of ${settledCurrent} settled payments in the selected window failed (${analysis.failureRate.toFixed(2)}% failure rate).`,
      detectionRule: `Demo threshold: failure rate >= ${INSIGHT_THRESHOLDS.failureConcentrationPercent}% across at least ${INSIGHT_THRESHOLDS.minSettledPaymentsForRate} settled payments.`,
      suggestedAction:
        "Inspect failed payment events and provider status breakdowns to isolate failing flows.",
      recommendationId: "compare_provider_failures",
      factIds: ["payments.failure_rate", "payments.failed_count", "payments.successful_count"],
      uncertaintyNote: null,
    });
  }

  const volumeAnomaly = anomalies.find((item) => item.metric === "daily_payment_volume");
  if (volumeAnomaly?.status === "unusual_activity") {
    insights.push({
      id: "insight.unusual_transaction_volume",
      type: "unusual_transaction_volume",
      severity: "attention",
      title: `Unusual daily payment volume on ${volumeAnomaly.evaluatedDate ?? "recent day"}`,
      explanation: volumeAnomaly.explanation,
      detectionRule: `Rolling ${volumeAnomaly.lookbackDays}-day median/MAD modified Z-score |M| >= ${volumeAnomaly.threshold} (heuristic).`,
      suggestedAction:
        "Review created payments on the highlighted UTC date to confirm expected checkout traffic.",
      recommendationId: "review_volume_spike",
      factIds: ["anomaly.daily_volume", "payments.total_count"],
      uncertaintyNote: "Statistical deviation does not prove fraud or unauthorized activity.",
    });
  }

  const revenueAnomaly = anomalies.find((item) => item.metric === "daily_gross_revenue");
  if (revenueAnomaly?.status === "unusual_activity") {
    insights.push({
      id: "insight.unusual_revenue_activity",
      type: "unusual_revenue_activity",
      severity: "attention",
      title: `Unusual daily revenue on ${revenueAnomaly.evaluatedDate ?? "recent day"}`,
      explanation: revenueAnomaly.explanation,
      detectionRule: `Rolling ${revenueAnomaly.lookbackDays}-day median/MAD modified Z-score |M| >= ${revenueAnomaly.threshold} (heuristic).`,
      suggestedAction:
        "Inspect succeeded transactions on that UTC date to verify high-value or clustered settlements.",
      recommendationId: "review_revenue_drivers",
      factIds: ["anomaly.daily_revenue", "revenue.current"],
      uncertaintyNote: "Statistical deviation does not establish fraud or compliance violations.",
    });
  }

  const hasPendingAccumulation =
    analysis.pendingPayments >= INSIGHT_THRESHOLDS.pendingPaymentCountThreshold ||
    (analysis.totalPayments >= INSIGHT_THRESHOLDS.minPaymentsForPendingShare &&
      analysis.pendingPayments * 100 >=
        analysis.totalPayments * INSIGHT_THRESHOLDS.pendingPaymentSharePercent);
  if (hasPendingAccumulation) {
    insights.push({
      id: "insight.pending_payment_accumulation",
      type: "pending_payment_accumulation",
      severity: "attention",
      title: `${analysis.pendingPayments} pending or processing payments (${formatUsdMinor(analysis.outstandingPendingVolumeMinor)})`,
      explanation: `${analysis.pendingPayments} payments created in this window remain pending or processing, representing ${formatUsdMinor(analysis.outstandingPendingVolumeMinor)} in unsettled volume.`,
      detectionRule: `Demo threshold: >= ${INSIGHT_THRESHOLDS.pendingPaymentCountThreshold} pending payments or >= ${INSIGHT_THRESHOLDS.pendingPaymentSharePercent}% of period volume.`,
      suggestedAction:
        "Review pending checkout sessions and verify background reconciliation worker status.",
      recommendationId: "review_pending_payments",
      factIds: ["payments.pending_count", "payments.pending_volume", "payments.total_count"],
      uncertaintyNote: null,
    });
  }

  if (analysis.pendingFeePayments > 0) {
    insights.push({
      id: "insight.pending_fee_accumulation",
      type: "pending_fee_accumulation",
      severity: "attention",
      title: `${analysis.pendingFeePayments} succeeded payments awaiting fee reconciliation`,
      explanation: `Net revenue (${formatUsdMinor(analysis.netRevenueMinor)}) currently excludes ${analysis.pendingFeePayments} succeeded payments whose processing fees remain pending.`,
      detectionRule:
        "Deterministic rule: any succeeded payment in the period with feeStatus = 'pending'.",
      suggestedAction:
        "Wait for fee reconciliation or run provider recovery for payments awaiting fee settlement.",
      recommendationId: "review_fee_reconciliation",
      factIds: ["fees.pending_count", "revenue.net_current", "fees.known_current"],
      uncertaintyNote:
        "Net revenue will remain marked incomplete until pending processing fees settle.",
    });
  }

  if (analysis.investigationRequiredCryptoCount > 0) {
    insights.push({
      id: "insight.crypto_investigation_required",
      type: "crypto_investigation_required",
      severity: "warning",
      title: `${analysis.investigationRequiredCryptoCount} crypto payments require investigation`,
      explanation: `${analysis.investigationRequiredCryptoCount} local crypto transfer evidence records are flagged investigation_required (such as mismatched amount, unexpected transfer, or chain reorg/orphaning).`,
      detectionRule:
        "Deterministic rule: crypto_transfer_evidence.confirmation_state = 'investigation_required'.",
      suggestedAction:
        "Open flagged local crypto transactions and compare on-chain evidence against expected receiving intent.",
      recommendationId: "inspect_crypto_investigations",
      factIds: ["reconciliation.investigation_count"],
      uncertaintyNote: null,
    });
  }

  const eligibleProviders = analysis.providerBreakdown.filter(
    (row) =>
      row.successRate !== null &&
      row.successfulPayments + row.failedPayments >= INSIGHT_THRESHOLDS.minSettledPerProvider,
  );
  if (eligibleProviders.length >= 2) {
    const sortedByRate = [...eligibleProviders].sort(
      (a, b) => (b.successRate ?? 0) - (a.successRate ?? 0),
    );
    const highest = sortedByRate[0]!;
    const lowest = sortedByRate[sortedByRate.length - 1]!;
    const gapPp = (highest.successRate ?? 0) - (lowest.successRate ?? 0);
    if (gapPp >= INSIGHT_THRESHOLDS.providerGapPp) {
      insights.push({
        id: "insight.provider_performance_difference",
        type: "provider_performance_difference",
        severity: "attention",
        title: `${gapPp.toFixed(1)} pp success-rate difference across providers`,
        explanation: `${highest.provider} achieved ${highest.successRate?.toFixed(2)}% success rate compared with ${lowest.successRate?.toFixed(2)}% for ${lowest.provider}.`,
        detectionRule: `Demo threshold: >= ${INSIGHT_THRESHOLDS.providerGapPp} pp spread between providers with at least ${INSIGHT_THRESHOLDS.minSettledPerProvider} settled payments each.`,
        suggestedAction:
          "Inspect failure patterns on the lower-performing provider before routing traffic changes.",
        recommendationId: "compare_provider_failures",
        factIds: [
          `providers.${highest.provider}.success_rate`,
          `providers.${lowest.provider}.success_rate`,
        ],
        uncertaintyNote:
          "Provider differences may reflect payment method mix or sandbox scenario testing rather than provider reliability alone.",
      });
    }
  }

  return insights;
}
