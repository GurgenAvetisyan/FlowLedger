import type { AnomalyDetectionResult } from "@flowledger/shared";
import { formatUtcDate } from "./time-windows.js";

export const ANOMALY_LOOKBACK_DAYS = 28;
export const ANOMALY_MIN_BASELINE_DAYS = 7;
export const ANOMALY_MODIFIED_Z_THRESHOLD = 3.5;

const DAY_MS = 24 * 60 * 60 * 1_000;

export interface DailyMetricPoint {
  date: string;
  grossRevenueMinor: bigint;
  paymentCount: number;
}

export interface AnomalyInput {
  intervalStart: Date;
  intervalEnd: Date;
  partialCurrentDayIncluded: boolean;
  firstActivityDate: string | null;
  dailySeries: DailyMetricPoint[];
}

function medianDoubledBigint(values: readonly bigint[]): bigint {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]! * 2n;
  }
  return sorted[mid - 1]! + sorted[mid]!;
}

function absBigint(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function roundHalfUpDiv2(valueDoubled: bigint): bigint {
  if (valueDoubled >= 0n) {
    return (valueDoubled + 1n) / 2n;
  }
  return -((-valueDoubled + 1n) / 2n);
}

function computeModifiedZScore(
  observed: bigint,
  medianDoubled: bigint,
  madDoubled: bigint,
): number {
  const numeratorScaled = 6745n * (observed * 2n - medianDoubled);
  const denominatorScaled = madDoubled * 10000n;
  // Convert bounded ratio via bigint scaling * 1000 for 3-decimal precision without overflow
  const milliScore = (numeratorScaled * 1000n) / denominatorScaled;
  const clamped =
    milliScore > 1_000_000n ? 1_000_000n : milliScore < -1_000_000n ? -1_000_000n : milliScore;
  return Math.round(Number(clamped) / 10) / 100;
}

function detectForMetric(
  metric: "daily_gross_revenue" | "daily_payment_volume",
  input: AnomalyInput,
): AnomalyDetectionResult {
  if (!input.firstActivityDate) {
    return {
      metric,
      status: "insufficient_history",
      evaluatedDate: null,
      observedValue: null,
      baselineMedian: null,
      baselineMad: null,
      baselineObservationCount: 0,
      modifiedZScore: null,
      threshold: ANOMALY_MODIFIED_Z_THRESHOLD,
      method: "rolling_median_mad",
      lookbackDays: ANOMALY_LOOKBACK_DAYS,
      explanation: "No recorded activity exists before the end of the selected period.",
    };
  }

  const valueByDate = new Map<string, bigint>();
  for (const row of input.dailySeries) {
    valueByDate.set(
      row.date,
      metric === "daily_gross_revenue" ? row.grossRevenueMinor : BigInt(row.paymentCount),
    );
  }

  const firstActivityTime = new Date(`${input.firstActivityDate}T00:00:00.000Z`).getTime();
  const lastDayInInterval = new Date(input.intervalEnd.getTime() - DAY_MS);
  const lastDayDate = formatUtcDate(lastDayInInterval);

  const candidates: Date[] = [];
  for (
    let cursor = new Date(input.intervalStart);
    cursor < input.intervalEnd;
    cursor = new Date(cursor.getTime() + DAY_MS)
  ) {
    const dateStr = formatUtcDate(cursor);
    if (cursor.getTime() < firstActivityTime) continue;
    if (input.partialCurrentDayIncluded && dateStr === lastDayDate) {
      const todayObserved = valueByDate.get(dateStr) ?? 0n;
      if (todayObserved === 0n && cursor.getTime() > input.intervalStart.getTime()) {
        continue;
      }
    }
    candidates.push(cursor);
  }

  let bestUnusual: AnomalyDetectionResult | null = null;
  let latestValid: AnomalyDetectionResult | null = null;

  for (const evaluatedDay of candidates) {
    const evalDate = formatUtcDate(evaluatedDay);
    const baselineStartMs = Math.max(
      firstActivityTime,
      evaluatedDay.getTime() - ANOMALY_LOOKBACK_DAYS * DAY_MS,
    );
    const baselineValues: bigint[] = [];
    for (let ms = baselineStartMs; ms < evaluatedDay.getTime(); ms += DAY_MS) {
      const key = formatUtcDate(new Date(ms));
      baselineValues.push(valueByDate.get(key) ?? 0n);
    }

    if (baselineValues.length < ANOMALY_MIN_BASELINE_DAYS) {
      continue;
    }

    const observed = valueByDate.get(evalDate) ?? 0n;
    const medianDoubled = medianDoubledBigint(baselineValues);
    const absDeviationsDoubled = baselineValues.map((val) => absBigint(val * 2n - medianDoubled));
    const madDoubled = medianDoubledBigint(absDeviationsDoubled) / 2n;

    const baselineMedian = roundHalfUpDiv2(medianDoubled).toString();
    const baselineMad = roundHalfUpDiv2(madDoubled).toString();

    if (madDoubled === 0n) {
      const matchesBaseline = observed * 2n === medianDoubled;
      const result: AnomalyDetectionResult = {
        metric,
        status: "zero_variance",
        evaluatedDate: evalDate,
        observedValue: observed.toString(),
        baselineMedian,
        baselineMad: "0",
        baselineObservationCount: baselineValues.length,
        modifiedZScore: null,
        threshold: ANOMALY_MODIFIED_Z_THRESHOLD,
        method: "rolling_median_mad",
        lookbackDays: ANOMALY_LOOKBACK_DAYS,
        explanation: matchesBaseline
          ? `Baseline across ${baselineValues.length} prior UTC days has zero dispersion (MAD = 0), and ${evalDate} matches the baseline median.`
          : `Baseline across ${baselineValues.length} prior UTC days has zero dispersion (MAD = 0); ${evalDate} differs from the constant baseline without a defined MAD score.`,
      };
      latestValid = result;
      continue;
    }

    const score = computeModifiedZScore(observed, medianDoubled, madDoubled);
    const isUnusual = Math.abs(score) >= ANOMALY_MODIFIED_Z_THRESHOLD;
    const result: AnomalyDetectionResult = {
      metric,
      status: isUnusual ? "unusual_activity" : "normal",
      evaluatedDate: evalDate,
      observedValue: observed.toString(),
      baselineMedian,
      baselineMad,
      baselineObservationCount: baselineValues.length,
      modifiedZScore: score,
      threshold: ANOMALY_MODIFIED_Z_THRESHOLD,
      method: "rolling_median_mad",
      lookbackDays: ANOMALY_LOOKBACK_DAYS,
      explanation: isUnusual
        ? `${evalDate} recorded modified Z-score ${score.toFixed(2)} against the preceding ${baselineValues.length}-day median/MAD baseline (heuristic threshold |M| >= ${ANOMALY_MODIFIED_Z_THRESHOLD}); this flags statistical deviation, not confirmed fraud.`
        : `${evalDate} is within the preceding ${baselineValues.length}-day rolling median/MAD baseline (modified Z-score ${score.toFixed(2)}).`,
    };
    latestValid = result;
    if (isUnusual) {
      bestUnusual = result;
    }
  }

  if (bestUnusual) return bestUnusual;
  if (latestValid) return latestValid;

  const historyDays = Math.max(
    0,
    Math.floor((input.intervalEnd.getTime() - firstActivityTime) / DAY_MS) - 1,
  );
  return {
    metric,
    status: "insufficient_history",
    evaluatedDate: candidates.length > 0 ? formatUtcDate(candidates[candidates.length - 1]!) : null,
    observedValue: null,
    baselineMedian: null,
    baselineMad: null,
    baselineObservationCount: Math.min(historyDays, ANOMALY_LOOKBACK_DAYS),
    modifiedZScore: null,
    threshold: ANOMALY_MODIFIED_Z_THRESHOLD,
    method: "rolling_median_mad",
    lookbackDays: ANOMALY_LOOKBACK_DAYS,
    explanation: `Fewer than ${ANOMALY_MIN_BASELINE_DAYS} prior UTC days of operating history exist before the candidate days in this window.`,
  };
}

export function detectAnomalies(input: AnomalyInput): AnomalyDetectionResult[] {
  return [
    detectForMetric("daily_gross_revenue", input),
    detectForMetric("daily_payment_volume", input),
  ];
}
