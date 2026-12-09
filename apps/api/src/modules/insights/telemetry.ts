import type { InsightsAnswerStatus, InsightsProviderMode } from "@flowledger/shared";
import { recordAiRequest } from "../observability/index.js";

export interface InsightsMetricsSnapshot {
  providerMode: InsightsProviderMode;
  requestsTotal: number;
  cacheHits: number;
  cacheMisses: number;
  validationFailures: number;
  fallbackCount: number;
  rateLimitRejections: number;
  backgroundRefreshes: number;
  lastDurationMs: number | null;
  providerAvailable: boolean;
  promptTokensTotal: number;
  completionTokensTotal: number;
  outcomes: Record<InsightsAnswerStatus, number>;
}

export class InsightsTelemetry {
  private requestsTotal = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private validationFailures = 0;
  private fallbackCount = 0;
  private rateLimitRejections = 0;
  private backgroundRefreshes = 0;
  private lastDurationMs: number | null = null;
  private providerAvailable = true;
  private promptTokensTotal = 0;
  private completionTokensTotal = 0;
  private readonly outcomes: Record<InsightsAnswerStatus, number> = {
    answered: 0,
    insufficient_data: 0,
    unsupported_question: 0,
    provider_unavailable: 0,
  };

  constructor(private readonly providerMode: InsightsProviderMode) {}

  recordCacheHit(): void {
    this.cacheHits += 1;
  }

  recordCacheMiss(): void {
    this.cacheMisses += 1;
  }

  recordRateLimitRejection(): void {
    this.rateLimitRejections += 1;
  }

  recordBackgroundRefresh(): void {
    this.backgroundRefreshes += 1;
  }

  recordProviderAvailability(available: boolean): void {
    this.providerAvailable = available;
  }

  recordGeneration(input: {
    durationMs: number;
    status: InsightsAnswerStatus;
    fallbackUsed: boolean;
    validationFailed: boolean;
    usage: {
      promptTokens: number | null;
      completionTokens: number | null;
    } | null;
  }): void {
    this.requestsTotal += 1;
    this.lastDurationMs = Math.max(0, Math.round(input.durationMs));
    this.outcomes[input.status] += 1;
    if (input.fallbackUsed) {
      this.fallbackCount += 1;
    }
    if (input.validationFailed) {
      this.validationFailures += 1;
    }
    if (input.usage?.promptTokens) {
      this.promptTokensTotal += input.usage.promptTokens;
    }
    if (input.usage?.completionTokens) {
      this.completionTokensTotal += input.usage.completionTokens;
    }
    recordAiRequest({
      surface: "insights",
      provider: this.providerMode,
      outcome: input.status,
      durationSeconds: Math.max(0, input.durationMs) / 1000,
      fallbackUsed: input.fallbackUsed,
    });
  }

  snapshot(): InsightsMetricsSnapshot {
    return {
      providerMode: this.providerMode,
      requestsTotal: this.requestsTotal,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      validationFailures: this.validationFailures,
      fallbackCount: this.fallbackCount,
      rateLimitRejections: this.rateLimitRejections,
      backgroundRefreshes: this.backgroundRefreshes,
      lastDurationMs: this.lastDurationMs,
      providerAvailable: this.providerAvailable,
      promptTokensTotal: this.promptTokensTotal,
      completionTokensTotal: this.completionTokensTotal,
      outcomes: { ...this.outcomes },
    };
  }
}
