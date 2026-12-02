import type { FinancialAnalysisSummary, ProviderPerformanceMetric } from "@flowledger/shared";
import type { ResolvedInsightsInterval } from "./time-windows.js";

export interface RawProviderAggregate {
  provider: string;
  totalPayments: number;
  successfulPayments: number;
  failedPayments: number;
  pendingPayments: number;
  grossRevenueMinor: bigint;
  succeededRevenueCount: number;
  knownFeesMinor: bigint;
  pendingFeePayments: number;
}

export interface RawFinancialAggregates {
  grossRevenueMinor: bigint;
  netEligibleGrossMinor: bigint;
  knownFeesMinor: bigint;
  pendingFeePayments: number;
  succeededRevenueCount: number;
  totalPayments: number;
  successfulPayments: number;
  failedPayments: number;
  pendingPayments: number;
  outstandingPendingVolumeMinor: bigint;
  previousGrossRevenueMinor: bigint;
  previousNetEligibleGrossMinor: bigint;
  previousKnownFeesMinor: bigint;
  previousPendingFeePayments: number;
  previousTotalPayments: number;
  previousSuccessfulPayments: number;
  previousFailedPayments: number;
  previousPendingPayments: number;
  investigationRequiredCryptoCount: number;
  providerRows: RawProviderAggregate[];
}

export function roundRatePercent(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10_000) / 100;
}

export function percentagePointChange(
  current: number | null,
  previous: number | null,
): number | null {
  if (current === null || previous === null) return null;
  return Math.round((current - previous) * 100) / 100;
}

export function bigintPercentChange(current: bigint, previous: bigint): number | null {
  if (previous <= 0n) return null;
  const scaled = ((current - previous) * 10_000n) / previous;
  return Number(scaled) / 100;
}

export function countPercentChange(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 10_000) / 100;
}

export function averageMinorHalfUp(totalMinor: bigint, count: number): string | null {
  if (count <= 0) return null;
  const divisor = BigInt(count);
  return ((totalMinor + divisor / 2n) / divisor).toString();
}

export function buildFinancialAnalysisSummary(
  raw: RawFinancialAggregates,
  interval: ResolvedInsightsInterval,
): FinancialAnalysisSummary {
  const settledCurrent = raw.successfulPayments + raw.failedPayments;
  const settledPrevious = raw.previousSuccessfulPayments + raw.previousFailedPayments;
  const currentSuccessRate = roundRatePercent(raw.successfulPayments, settledCurrent);
  const currentFailureRate = roundRatePercent(raw.failedPayments, settledCurrent);
  const previousSuccessRate = roundRatePercent(raw.previousSuccessfulPayments, settledPrevious);

  const isEmptyDataset =
    raw.totalPayments === 0 &&
    raw.grossRevenueMinor === 0n &&
    raw.previousTotalPayments === 0 &&
    raw.previousGrossRevenueMinor === 0n &&
    raw.investigationRequiredCryptoCount === 0;

  const providerBreakdown: ProviderPerformanceMetric[] = [...raw.providerRows]
    .sort((left, right) => {
      if (right.grossRevenueMinor !== left.grossRevenueMinor) {
        return right.grossRevenueMinor > left.grossRevenueMinor ? 1 : -1;
      }
      return left.provider.localeCompare(right.provider);
    })
    .map((row) => {
      const settled = row.successfulPayments + row.failedPayments;
      return {
        provider: row.provider,
        totalPayments: row.totalPayments,
        successfulPayments: row.successfulPayments,
        failedPayments: row.failedPayments,
        pendingPayments: row.pendingPayments,
        grossRevenueMinor: row.grossRevenueMinor.toString(),
        knownFeesMinor: row.knownFeesMinor.toString(),
        pendingFeePayments: row.pendingFeePayments,
        successRate: roundRatePercent(row.successfulPayments, settled),
        failureRate: roundRatePercent(row.failedPayments, settled),
        averageSuccessfulValueMinor: averageMinorHalfUp(
          row.grossRevenueMinor,
          row.succeededRevenueCount,
        ),
      };
    });

  return {
    currency: "USD",
    interval: {
      start: interval.start.toISOString(),
      end: interval.end.toISOString(),
      previousStart: interval.previousStart.toISOString(),
      previousEnd: interval.previousEnd.toISOString(),
      durationDays: interval.durationDays,
      partialCurrentDayIncluded: interval.partialCurrentDayIncluded,
    },
    isEmptyDataset,
    grossRevenueMinor: raw.grossRevenueMinor.toString(),
    knownFeesMinor: raw.knownFeesMinor.toString(),
    netRevenueMinor: (raw.netEligibleGrossMinor - raw.knownFeesMinor).toString(),
    netRevenueComplete: raw.pendingFeePayments === 0,
    pendingFeePayments: raw.pendingFeePayments,
    totalPayments: raw.totalPayments,
    successfulPayments: raw.successfulPayments,
    failedPayments: raw.failedPayments,
    pendingPayments: raw.pendingPayments,
    outstandingPendingVolumeMinor: raw.outstandingPendingVolumeMinor.toString(),
    successRate: currentSuccessRate,
    failureRate: currentFailureRate,
    averageSuccessfulValueMinor: averageMinorHalfUp(
      raw.grossRevenueMinor,
      raw.succeededRevenueCount,
    ),
    previousPeriod: {
      grossRevenueMinor: raw.previousGrossRevenueMinor.toString(),
      knownFeesMinor: raw.previousKnownFeesMinor.toString(),
      netRevenueMinor: (raw.previousNetEligibleGrossMinor - raw.previousKnownFeesMinor).toString(),
      netRevenueComplete: raw.previousPendingFeePayments === 0,
      pendingFeePayments: raw.previousPendingFeePayments,
      totalPayments: raw.previousTotalPayments,
      successfulPayments: raw.previousSuccessfulPayments,
      failedPayments: raw.previousFailedPayments,
      pendingPayments: raw.previousPendingPayments,
      successRate: previousSuccessRate,
    },
    changes: {
      grossRevenueDeltaMinor: (raw.grossRevenueMinor - raw.previousGrossRevenueMinor).toString(),
      grossRevenueChangePercent: bigintPercentChange(
        raw.grossRevenueMinor,
        raw.previousGrossRevenueMinor,
      ),
      totalPaymentsDelta: raw.totalPayments - raw.previousTotalPayments,
      totalPaymentsChangePercent: countPercentChange(raw.totalPayments, raw.previousTotalPayments),
      successRateChangePp: percentagePointChange(currentSuccessRate, previousSuccessRate),
    },
    investigationRequiredCryptoCount: raw.investigationRequiredCryptoCount,
    providerBreakdown,
  };
}
