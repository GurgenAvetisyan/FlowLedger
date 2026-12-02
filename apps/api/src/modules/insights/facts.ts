import { createHash } from "node:crypto";
import type {
  AnomalyDetectionResult,
  DetectedInsight,
  FinancialAnalysisSummary,
  FinancialFact,
} from "@flowledger/shared";

export const CONTEXT_SCHEMA_VERSION = "1.0";
export const PROMPT_TEMPLATE_VERSION = "2026-12-02.v3";

export function formatUsdMinor(minorString: string): string {
  const negative = minorString.startsWith("-");
  const unsigned = negative ? minorString.slice(1) : minorString;
  const minor = BigInt(unsigned);
  const whole = minor / 100n;
  const cents = (minor % 100n).toString().padStart(2, "0");
  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}$${wholeFormatted}.${cents}`;
}

export function formatSignedUsdMinor(minorString: string): string {
  if (minorString === "0") return "$0.00";
  if (minorString.startsWith("-")) return formatUsdMinor(minorString);
  return `+${formatUsdMinor(minorString)}`;
}

export function buildFinancialFacts(
  analysis: FinancialAnalysisSummary,
  anomalies: readonly AnomalyDetectionResult[],
  sourceTimestamp: string,
): FinancialFact[] {
  const period = {
    start: analysis.interval.start,
    end: analysis.interval.end,
    previousStart: analysis.interval.previousStart,
    previousEnd: analysis.interval.previousEnd,
  };

  const facts: FinancialFact[] = [
    {
      id: "revenue.current",
      metricType: "gross_revenue",
      value: analysis.grossRevenueMinor,
      displayValue: formatUsdMinor(analysis.grossRevenueMinor),
      unit: "usd_minor",
      currency: "USD",
      period,
      comparisonValue: analysis.previousPeriod.grossRevenueMinor,
      changeValue: analysis.changes.grossRevenueDeltaMinor,
      availability: "available",
      methodology:
        "Exact integer sum of USD minor units for succeeded payments with succeededAt in [start, end).",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "revenue.previous",
      metricType: "previous_gross_revenue",
      value: analysis.previousPeriod.grossRevenueMinor,
      displayValue: formatUsdMinor(analysis.previousPeriod.grossRevenueMinor),
      unit: "usd_minor",
      currency: "USD",
      period,
      comparisonValue: null,
      changeValue: null,
      availability: "available",
      methodology:
        "Exact integer sum of USD minor units for succeeded payments with succeededAt in [previousStart, previousEnd).",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "revenue.change",
      metricType: "gross_revenue_change",
      value:
        analysis.changes.grossRevenueChangePercent === null
          ? null
          : analysis.changes.grossRevenueChangePercent.toFixed(2),
      displayValue:
        analysis.changes.grossRevenueChangePercent === null
          ? `${formatSignedUsdMinor(analysis.changes.grossRevenueDeltaMinor)} (relative % unavailable: prior period gross revenue was $0.00)`
          : `${analysis.changes.grossRevenueChangePercent >= 0 ? "+" : ""}${analysis.changes.grossRevenueChangePercent.toFixed(2)}% (${formatSignedUsdMinor(analysis.changes.grossRevenueDeltaMinor)})`,
      unit: "percent",
      currency: "USD",
      period,
      comparisonValue: analysis.previousPeriod.grossRevenueMinor,
      changeValue: analysis.changes.grossRevenueDeltaMinor,
      availability:
        analysis.changes.grossRevenueChangePercent === null ? "unavailable" : "available",
      methodology:
        "Relative change vs preceding equal-duration UTC period; null when prior revenue is $0.00.",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "revenue.net_current",
      metricType: "net_revenue",
      value: analysis.netRevenueMinor,
      displayValue: analysis.netRevenueComplete
        ? formatUsdMinor(analysis.netRevenueMinor)
        : `${formatUsdMinor(analysis.netRevenueMinor)} (known fees only; ${analysis.pendingFeePayments} pending fee reconciliation)`,
      unit: "usd_minor",
      currency: "USD",
      period,
      comparisonValue: analysis.previousPeriod.netRevenueMinor,
      changeValue: null,
      availability: analysis.netRevenueComplete ? "available" : "incomplete",
      methodology:
        "Sum of (amountMinor - feeMinor) for succeeded payments where feeStatus is not pending.",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "fees.known_current",
      metricType: "known_processing_fees",
      value: analysis.knownFeesMinor,
      displayValue: formatUsdMinor(analysis.knownFeesMinor),
      unit: "usd_minor",
      currency: "USD",
      period,
      comparisonValue: analysis.previousPeriod.knownFeesMinor,
      changeValue: null,
      availability: analysis.netRevenueComplete ? "available" : "incomplete",
      methodology:
        "Sum of feeMinor for succeeded payments with non-pending feeStatus in [start, end).",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "fees.pending_count",
      metricType: "pending_fee_payments",
      value: String(analysis.pendingFeePayments),
      displayValue: `${analysis.pendingFeePayments} payments with pending processing fees`,
      unit: "count",
      currency: null,
      period,
      comparisonValue: String(analysis.previousPeriod.pendingFeePayments),
      changeValue: null,
      availability: "available",
      methodology: "Count of succeeded payments in [start, end) with feeStatus = 'pending'.",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.total_count",
      metricType: "total_payment_count",
      value: String(analysis.totalPayments),
      displayValue: `${analysis.totalPayments} payments`,
      unit: "count",
      currency: null,
      period,
      comparisonValue: String(analysis.previousPeriod.totalPayments),
      changeValue:
        analysis.changes.totalPaymentsChangePercent === null
          ? null
          : analysis.changes.totalPaymentsChangePercent.toFixed(2),
      availability: "available",
      methodology: "Count of payments created in [start, end).",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.successful_count",
      metricType: "successful_payment_count",
      value: String(analysis.successfulPayments),
      displayValue: `${analysis.successfulPayments} succeeded payments`,
      unit: "count",
      currency: null,
      period,
      comparisonValue: String(analysis.previousPeriod.successfulPayments),
      changeValue: null,
      availability: "available",
      methodology: "Count of payments created in [start, end) with status = 'succeeded'.",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.failed_count",
      metricType: "failed_payment_count",
      value: String(analysis.failedPayments),
      displayValue: `${analysis.failedPayments} failed payments`,
      unit: "count",
      currency: null,
      period,
      comparisonValue: String(analysis.previousPeriod.failedPayments),
      changeValue: null,
      availability: "available",
      methodology: "Count of payments created in [start, end) with status = 'failed'.",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.pending_count",
      metricType: "pending_payment_count",
      value: String(analysis.pendingPayments),
      displayValue: `${analysis.pendingPayments} pending or processing payments`,
      unit: "count",
      currency: null,
      period,
      comparisonValue: String(analysis.previousPeriod.pendingPayments),
      changeValue: null,
      availability: "available",
      methodology:
        "Count of payments created in [start, end) with status in ('pending', 'processing').",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.pending_volume",
      metricType: "outstanding_pending_volume",
      value: analysis.outstandingPendingVolumeMinor,
      displayValue: formatUsdMinor(analysis.outstandingPendingVolumeMinor),
      unit: "usd_minor",
      currency: "USD",
      period,
      comparisonValue: null,
      changeValue: null,
      availability: "available",
      methodology:
        "Exact sum of amountMinor for pending or processing payments created in [start, end).",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.success_rate",
      metricType: "payment_success_rate",
      value: analysis.successRate === null ? null : analysis.successRate.toFixed(2),
      displayValue:
        analysis.successRate === null
          ? "Unavailable (no settled payments)"
          : `${analysis.successRate.toFixed(2)}%`,
      unit: "percent",
      currency: null,
      period,
      comparisonValue:
        analysis.previousPeriod.successRate === null
          ? null
          : analysis.previousPeriod.successRate.toFixed(2),
      changeValue:
        analysis.changes.successRateChangePp === null
          ? null
          : analysis.changes.successRateChangePp.toFixed(2),
      availability: analysis.successRate === null ? "unavailable" : "available",
      methodology:
        "successful / (successful + failed) * 100 for created-at cohort; null when denominator is zero.",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.failure_rate",
      metricType: "payment_failure_rate",
      value: analysis.failureRate === null ? null : analysis.failureRate.toFixed(2),
      displayValue:
        analysis.failureRate === null
          ? "Unavailable (no settled payments)"
          : `${analysis.failureRate.toFixed(2)}%`,
      unit: "percent",
      currency: null,
      period,
      comparisonValue: null,
      changeValue: null,
      availability: analysis.failureRate === null ? "unavailable" : "available",
      methodology:
        "failed / (successful + failed) * 100 for created-at cohort; null when denominator is zero.",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.success_rate.change_pp",
      metricType: "payment_success_rate_change_pp",
      value:
        analysis.changes.successRateChangePp === null
          ? null
          : analysis.changes.successRateChangePp.toFixed(2),
      displayValue:
        analysis.changes.successRateChangePp === null
          ? "Unavailable (missing settled cohort in current or prior period)"
          : `${analysis.changes.successRateChangePp >= 0 ? "+" : ""}${analysis.changes.successRateChangePp.toFixed(2)} pp`,
      unit: "percentage_points",
      currency: null,
      period,
      comparisonValue:
        analysis.previousPeriod.successRate === null
          ? null
          : analysis.previousPeriod.successRate.toFixed(2),
      changeValue:
        analysis.changes.successRateChangePp === null
          ? null
          : analysis.changes.successRateChangePp.toFixed(2),
      availability: analysis.changes.successRateChangePp === null ? "unavailable" : "available",
      methodology:
        "Absolute percentage-point delta (current success rate minus previous success rate).",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "payments.average_value",
      metricType: "average_successful_transaction_value",
      value: analysis.averageSuccessfulValueMinor,
      displayValue:
        analysis.averageSuccessfulValueMinor === null
          ? "Unavailable (no succeeded payments)"
          : formatUsdMinor(analysis.averageSuccessfulValueMinor),
      unit: "usd_minor",
      currency: "USD",
      period,
      comparisonValue: null,
      changeValue: null,
      availability: analysis.averageSuccessfulValueMinor === null ? "unavailable" : "available",
      methodology: "Integer minor-unit half-up average of succeeded payments in [start, end).",
      provider: null,
      sourceTimestamp,
    },
    {
      id: "reconciliation.investigation_count",
      metricType: "crypto_investigation_required_count",
      value: String(analysis.investigationRequiredCryptoCount),
      displayValue: `${analysis.investigationRequiredCryptoCount} crypto payments requiring investigation`,
      unit: "count",
      currency: null,
      period,
      comparisonValue: null,
      changeValue: null,
      availability: "available",
      methodology:
        "Count of merchant crypto transfer evidence records marked investigation_required observed before period end.",
      provider: "local_crypto",
      sourceTimestamp,
    },
  ];

  for (const anomaly of anomalies) {
    const factId =
      anomaly.metric === "daily_gross_revenue" ? "anomaly.daily_revenue" : "anomaly.daily_volume";
    facts.push({
      id: factId,
      metricType: `anomaly_${anomaly.metric}`,
      value: anomaly.modifiedZScore === null ? null : anomaly.modifiedZScore.toFixed(2),
      displayValue:
        anomaly.status === "unusual_activity" && anomaly.evaluatedDate
          ? `Unusual activity on ${anomaly.evaluatedDate} (modified Z-score ${anomaly.modifiedZScore?.toFixed(2) ?? "n/a"})`
          : anomaly.status === "zero_variance"
            ? `Zero baseline dispersion (${anomaly.baselineObservationCount} days)`
            : anomaly.status === "insufficient_history"
              ? `Insufficient history (${anomaly.baselineObservationCount} baseline days)`
              : `Normal (${anomaly.evaluatedDate ?? "period"})`,
      unit: "status",
      currency: anomaly.metric === "daily_gross_revenue" ? "USD" : null,
      period,
      comparisonValue: anomaly.baselineMedian,
      changeValue: anomaly.observedValue,
      availability: anomaly.status === "insufficient_history" ? "unavailable" : "available",
      methodology: "Rolling 28-day Median/MAD modified Z-score excluding the evaluated day.",
      provider: null,
      sourceTimestamp,
    });
  }

  for (const row of analysis.providerBreakdown) {
    facts.push(
      {
        id: `providers.${row.provider}.success_rate`,
        metricType: "provider_success_rate",
        value: row.successRate === null ? null : row.successRate.toFixed(2),
        displayValue:
          row.successRate === null
            ? `${row.provider}: Unavailable (no settled payments)`
            : `${row.provider}: ${row.successRate.toFixed(2)}% (${row.successfulPayments} succeeded, ${row.failedPayments} failed)`,
        unit: "percent",
        currency: null,
        period,
        comparisonValue: null,
        changeValue: null,
        availability: row.successRate === null ? "unavailable" : "available",
        methodology: "Provider-level successful / (successful + failed) * 100 in [start, end).",
        provider: row.provider,
        sourceTimestamp,
      },
      {
        id: `providers.${row.provider}.gross_revenue`,
        metricType: "provider_gross_revenue",
        value: row.grossRevenueMinor,
        displayValue: `${row.provider}: ${formatUsdMinor(row.grossRevenueMinor)}`,
        unit: "usd_minor",
        currency: "USD",
        period,
        comparisonValue: null,
        changeValue: null,
        availability: "available",
        methodology: "Provider-level succeeded payment amount sum in [start, end).",
        provider: row.provider,
        sourceTimestamp,
      },
    );
  }

  return facts;
}

export function computeContextFingerprint(input: {
  merchantId: string;
  currency: "USD";
  analysis: FinancialAnalysisSummary;
  anomalies: readonly AnomalyDetectionResult[];
  insights: readonly DetectedInsight[];
}): string {
  const canonicalPayload = JSON.stringify({
    contextSchemaVersion: CONTEXT_SCHEMA_VERSION,
    promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
    merchantId: input.merchantId,
    currency: input.currency,
    analysis: input.analysis,
    anomalies: input.anomalies,
    insights: input.insights,
  });
  return createHash("sha256").update(canonicalPayload).digest("hex");
}
