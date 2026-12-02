import { HttpError } from "../../middleware/errors.js";

const DAY_MS = 24 * 60 * 60 * 1_000;
export const MAX_INSIGHTS_RANGE_DAYS = 90;

export interface InsightsPeriodSelection {
  preset?: "7d" | "30d" | "90d" | undefined;
  start?: string | undefined;
  end?: string | undefined;
}

export interface ResolvedInsightsInterval {
  periodKey: string;
  start: Date;
  end: Date;
  previousStart: Date;
  previousEnd: Date;
  durationDays: number;
  partialCurrentDayIncluded: boolean;
}

export function utcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function parseUtcIsoDate(value: string): Date {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, "Invalid date range");
  }
  return date;
}

export function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function resolveInsightsInterval(
  selection: InsightsPeriodSelection,
  now: Date = new Date(),
): ResolvedInsightsInterval {
  const todayStart = utcDayStart(now);
  const maxAllowedEnd = new Date(todayStart.getTime() + DAY_MS);

  if (selection.start && selection.end) {
    const start = parseUtcIsoDate(selection.start);
    const end = parseUtcIsoDate(selection.end);
    const durationMs = end.getTime() - start.getTime();
    if (durationMs <= 0 || durationMs > MAX_INSIGHTS_RANGE_DAYS * DAY_MS) {
      throw new HttpError(400, "Invalid date range");
    }
    if (end.getTime() > maxAllowedEnd.getTime()) {
      throw new HttpError(400, "Future date ranges are not permitted");
    }
    const durationDays = Math.round(durationMs / DAY_MS);
    const previousStart = new Date(start.getTime() - durationMs);
    return {
      periodKey: `custom:${selection.start}..${selection.end}`,
      start,
      end,
      previousStart,
      previousEnd: start,
      durationDays,
      partialCurrentDayIncluded: end.getTime() > now.getTime() && start.getTime() < now.getTime(),
    };
  }

  const preset = selection.preset ?? "30d";
  const days = preset === "7d" ? 7 : preset === "90d" ? 90 : 30;
  const durationMs = days * DAY_MS;
  const end = maxAllowedEnd;
  const start = new Date(end.getTime() - durationMs);
  const previousStart = new Date(start.getTime() - durationMs);

  return {
    periodKey: `preset:${preset}`,
    start,
    end,
    previousStart,
    previousEnd: start,
    durationDays: days,
    partialCurrentDayIncluded: now.getTime() < end.getTime() && now.getTime() >= start.getTime(),
  };
}
