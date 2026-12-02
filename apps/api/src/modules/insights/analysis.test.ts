import { describe, expect, it } from "vitest";
import { HttpError } from "../../middleware/errors.js";
import { buildFinancialAnalysisSummary, type RawFinancialAggregates } from "./analysis.js";
import { detectAnomalies } from "./anomaly.js";
import { buildFinancialFacts, formatUsdMinor } from "./facts.js";
import { detectFinancialInsights } from "./rules-detector.js";
import { resolveInsightsInterval } from "./time-windows.js";

function emptyRaw(overrides: Partial<RawFinancialAggregates> = {}): RawFinancialAggregates {
  return {
    grossRevenueMinor: 0n,
    netEligibleGrossMinor: 0n,
    knownFeesMinor: 0n,
    pendingFeePayments: 0,
    succeededRevenueCount: 0,
    totalPayments: 0,
    successfulPayments: 0,
    failedPayments: 0,
    pendingPayments: 0,
    outstandingPendingVolumeMinor: 0n,
    previousGrossRevenueMinor: 0n,
    previousNetEligibleGrossMinor: 0n,
    previousKnownFeesMinor: 0n,
    previousPendingFeePayments: 0,
    previousTotalPayments: 0,
    previousSuccessfulPayments: 0,
    previousFailedPayments: 0,
    previousPendingPayments: 0,
    investigationRequiredCryptoCount: 0,
    providerRows: [],
    ...overrides,
  };
}

describe("time windows and boundaries", () => {
  it("computes non-overlapping half-open UTC intervals and detects partial current UTC day", () => {
    const now = new Date("2026-12-02T14:30:00.000Z");
    const interval = resolveInsightsInterval({ preset: "7d" }, now);
    expect(interval.start.toISOString()).toBe("2026-11-26T00:00:00.000Z");
    expect(interval.end.toISOString()).toBe("2026-12-03T00:00:00.000Z");
    expect(interval.previousEnd.toISOString()).toBe(interval.start.toISOString());
    expect(interval.previousStart.toISOString()).toBe("2026-11-19T00:00:00.000Z");
    expect(interval.durationDays).toBe(7);
    expect(interval.partialCurrentDayIncluded).toBe(true);
  });

  it("treats historical custom ranges as complete UTC days and rejects future ranges", () => {
    const now = new Date("2026-12-02T14:30:00.000Z");
    const closed = resolveInsightsInterval({ start: "2026-11-01", end: "2026-12-01" }, now);
    expect(closed.durationDays).toBe(30);
    expect(closed.partialCurrentDayIncluded).toBe(false);

    expect(() => resolveInsightsInterval({ start: "2026-12-01", end: "2026-12-10" }, now)).toThrow(
      HttpError,
    );
    expect(() => resolveInsightsInterval({ start: "2026-08-01", end: "2026-12-01" }, now)).toThrow(
      HttpError,
    );
  });
});

describe("deterministic financial calculations and monetary precision", () => {
  const now = new Date("2026-12-02T10:00:00.000Z");
  const interval = resolveInsightsInterval({ start: "2026-11-01", end: "2026-12-01" }, now);

  it("handles empty datasets, zero denominators, and previous revenue of zero safely", () => {
    const empty = buildFinancialAnalysisSummary(emptyRaw(), interval);
    expect(empty.isEmptyDataset).toBe(true);
    expect(empty.successRate).toBeNull();
    expect(empty.failureRate).toBeNull();
    expect(empty.averageSuccessfulValueMinor).toBeNull();
    expect(empty.changes.grossRevenueChangePercent).toBeNull();
    expect(empty.changes.successRateChangePp).toBeNull();

    const fromZero = buildFinancialAnalysisSummary(
      emptyRaw({
        grossRevenueMinor: 15_000n,
        netEligibleGrossMinor: 15_000n,
        knownFeesMinor: 450n,
        succeededRevenueCount: 2,
        totalPayments: 2,
        successfulPayments: 2,
      }),
      interval,
    );
    expect(fromZero.isEmptyDataset).toBe(false);
    expect(fromZero.changes.grossRevenueDeltaMinor).toBe("15000");
    expect(fromZero.changes.grossRevenueChangePercent).toBeNull();
    expect(fromZero.averageSuccessfulValueMinor).toBe("7500");
  });

  it("preserves exact bigint precision beyond MAX_SAFE_INTEGER and distinguishes pp changes", () => {
    const largeAmount = 9_007_199_254_740_993n;
    const summary = buildFinancialAnalysisSummary(
      emptyRaw({
        grossRevenueMinor: largeAmount,
        netEligibleGrossMinor: largeAmount - 50_000n,
        knownFeesMinor: 1_000n,
        pendingFeePayments: 1,
        succeededRevenueCount: 4,
        totalPayments: 6,
        successfulPayments: 3,
        failedPayments: 1,
        pendingPayments: 2,
        outstandingPendingVolumeMinor: 25_000n,
        previousGrossRevenueMinor: 5_000_000n,
        previousTotalPayments: 5,
        previousSuccessfulPayments: 4,
        previousFailedPayments: 0,
        investigationRequiredCryptoCount: 1,
        providerRows: [
          {
            provider: "stripe_test",
            totalPayments: 3,
            successfulPayments: 3,
            failedPayments: 0,
            pendingPayments: 0,
            grossRevenueMinor: largeAmount - 50_000n,
            succeededRevenueCount: 3,
            knownFeesMinor: 1_000n,
            pendingFeePayments: 0,
          },
          {
            provider: "local_crypto",
            totalPayments: 3,
            successfulPayments: 0,
            failedPayments: 1,
            pendingPayments: 2,
            grossRevenueMinor: 50_000n,
            succeededRevenueCount: 1,
            knownFeesMinor: 0n,
            pendingFeePayments: 1,
          },
        ],
      }),
      interval,
    );

    expect(summary.grossRevenueMinor).toBe("9007199254740993");
    expect(formatUsdMinor(summary.grossRevenueMinor)).toBe("$90,071,992,547,409.93");
    expect(summary.netRevenueComplete).toBe(false);
    expect(summary.successRate).toBe(75);
    expect(summary.failureRate).toBe(25);
    expect(summary.previousPeriod.successRate).toBe(100);
    expect(summary.changes.successRateChangePp).toBe(-25);
    expect(summary.providerBreakdown).toHaveLength(2);

    const facts = buildFinancialFacts(summary, [], now.toISOString());
    expect(facts.find((f) => f.id === "revenue.current")?.value).toBe("9007199254740993");
    expect(facts.find((f) => f.id === "payments.success_rate.change_pp")?.value).toBe("-25.00");
    expect(facts.find((f) => f.id === "reconciliation.investigation_count")?.value).toBe("1");
  });
});

describe("anomaly detection and deterministic insight rules", () => {
  it("handles sparse history, zero variance, normal baselines, and unusual spikes deterministically", () => {
    const start = new Date("2026-11-24T00:00:00.000Z");
    const end = new Date("2026-12-01T00:00:00.000Z");

    const sparse = detectAnomalies({
      intervalStart: start,
      intervalEnd: end,
      partialCurrentDayIncluded: false,
      firstActivityDate: "2026-11-28",
      dailySeries: [{ date: "2026-11-29", grossRevenueMinor: 10_000n, paymentCount: 3 }],
    });
    expect(sparse.every((item) => item.status === "insufficient_history")).toBe(true);

    const constantSeries = Array.from({ length: 15 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 10, 10 + index)).toISOString().slice(0, 10);
      return { date, grossRevenueMinor: 10_000n, paymentCount: 5 };
    });
    const zeroVar = detectAnomalies({
      intervalStart: start,
      intervalEnd: end,
      partialCurrentDayIncluded: false,
      firstActivityDate: "2026-11-10",
      dailySeries: constantSeries,
    });
    expect(zeroVar.every((item) => item.status === "zero_variance")).toBe(true);
    expect(zeroVar.every((item) => item.modifiedZScore === null)).toBe(true);

    // Varying baseline excluding evaluated spike day on 2026-11-30
    const baselineAndSpike = Array.from({ length: 14 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 10, 16 + index)).toISOString().slice(0, 10);
      const rev = 10_000n + BigInt((index % 3) * 1_000);
      return { date, grossRevenueMinor: rev, paymentCount: 4 + (index % 3) };
    });
    baselineAndSpike.push({
      date: "2026-11-30",
      grossRevenueMinor: 150_000n,
      paymentCount: 45,
    });

    const firstRun = detectAnomalies({
      intervalStart: start,
      intervalEnd: end,
      partialCurrentDayIncluded: false,
      firstActivityDate: "2026-11-16",
      dailySeries: baselineAndSpike,
    });
    const secondRun = detectAnomalies({
      intervalStart: start,
      intervalEnd: end,
      partialCurrentDayIncluded: false,
      firstActivityDate: "2026-11-16",
      dailySeries: baselineAndSpike,
    });
    expect(firstRun).toEqual(secondRun);
    expect(firstRun[0]?.status).toBe("unusual_activity");
    expect(firstRun[0]?.evaluatedDate).toBe("2026-11-30");
    expect(firstRun[0]?.modifiedZScore).toBeGreaterThan(3.5);
    expect(firstRun[1]?.status).toBe("unusual_activity");

    // Verify baseline excluded the spike day itself by checking baselineMedian ~ 11000
    expect(Number(firstRun[0]?.baselineMedian)).toBeLessThan(15_000);
  });

  it("triggers deterministic insights across revenue, success rate, pending, fees, crypto, and providers", () => {
    const now = new Date("2026-12-02T10:00:00.000Z");
    const interval = resolveInsightsInterval({ start: "2026-11-01", end: "2026-12-01" }, now);
    const analysis = buildFinancialAnalysisSummary(
      emptyRaw({
        grossRevenueMinor: 5_000n,
        netEligibleGrossMinor: 4_000n,
        knownFeesMinor: 120n,
        pendingFeePayments: 1,
        succeededRevenueCount: 3,
        totalPayments: 10,
        successfulPayments: 3,
        failedPayments: 4,
        pendingPayments: 3,
        outstandingPendingVolumeMinor: 9_000n,
        previousGrossRevenueMinor: 20_000n,
        previousTotalPayments: 6,
        previousSuccessfulPayments: 6,
        previousFailedPayments: 0,
        investigationRequiredCryptoCount: 2,
        providerRows: [
          {
            provider: "stripe_test",
            totalPayments: 3,
            successfulPayments: 3,
            failedPayments: 0,
            pendingPayments: 0,
            grossRevenueMinor: 4_000n,
            succeededRevenueCount: 2,
            knownFeesMinor: 120n,
            pendingFeePayments: 0,
          },
          {
            provider: "local_simulator",
            totalPayments: 7,
            successfulPayments: 0,
            failedPayments: 4,
            pendingPayments: 3,
            grossRevenueMinor: 1_000n,
            succeededRevenueCount: 1,
            knownFeesMinor: 0n,
            pendingFeePayments: 1,
          },
        ],
      }),
      interval,
    );

    const insights = detectFinancialInsights(analysis, []);
    const types = new Set(insights.map((item) => item.type));
    expect(types).toContain("material_revenue_decrease");
    expect(types).toContain("success_rate_deterioration");
    expect(types).toContain("failure_concentration");
    expect(types).toContain("pending_payment_accumulation");
    expect(types).toContain("pending_fee_accumulation");
    expect(types).toContain("crypto_investigation_required");
    expect(types).toContain("provider_performance_difference");
  });
});
