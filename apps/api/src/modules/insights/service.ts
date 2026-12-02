import {
  insightsAskResponseSchema,
  insightsOverviewResponseSchema,
  insightsRefreshResponseSchema,
  insightsStatusResponseSchema,
  type InsightsAskRequest,
  type InsightsAskResponse,
  type InsightsOverviewResponse,
  type InsightsPeriodQuery,
  type InsightsRefreshRequest,
  type InsightsRefreshResponse,
  type InsightsStatusResponse,
} from "@flowledger/shared";
import type { Logger } from "pino";
import { logSanitizedError } from "../../logger.js";
import type { InsightsRedisCache } from "./cache.js";
import type { FinancialInsightsProvider } from "./providers/types.js";
import type { RulesInsightsProvider } from "./providers/rules-provider.js";
import {
  computeSnapshotCacheKey,
  type DrizzleInsightsRepository,
  type InsightsAccessResult,
} from "./repository.js";
import type { InsightsTelemetry } from "./telemetry.js";
import { resolveInsightsInterval, type InsightsPeriodSelection } from "./time-windows.js";

export interface InsightsJobEnqueuer {
  enqueueRefresh(payload: {
    merchantId: string;
    currency: "USD";
    preset?: "7d" | "30d" | "90d" | undefined;
    start?: string | undefined;
    end?: string | undefined;
    trigger: "manual" | "scheduled";
    periodKey: string;
    providerMode: "rules" | "ollama" | "openai_compatible";
  }): Promise<string | undefined>;
  isHealthy?(): Promise<boolean>;
}

export interface InsightsServiceOptions {
  repository: DrizzleInsightsRepository;
  configuredProvider: FinancialInsightsProvider;
  rulesProvider: RulesInsightsProvider;
  cache: InsightsRedisCache;
  telemetry: InsightsTelemetry;
  logger: Logger;
  cacheTtlSeconds: number;
  maxQuestionLength: number;
  jobEnqueuer?: InsightsJobEnqueuer | undefined;
  now?: () => Date;
}

export class InsightsService {
  private readonly now: () => Date;
  private readonly inFlightOverview = new Map<string, Promise<InsightsOverviewResponse>>();
  private readonly inFlightAsk = new Map<string, Promise<InsightsAskResponse>>();
  private readonly inFlightRefresh = new Map<string, Promise<InsightsRefreshResponse>>();

  constructor(private readonly options: InsightsServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async getOverview(
    userId: string,
    merchantId: string,
    query: InsightsPeriodQuery,
    signal?: AbortSignal,
  ): Promise<InsightsAccessResult<InsightsOverviewResponse>> {
    const startMs = Date.now();
    const currentNow = this.now();
    const interval = resolveInsightsInterval(query, currentNow);
    const contextResult = await this.options.repository.loadContextForMember(
      userId,
      merchantId,
      interval,
      currentNow,
    );
    if (contextResult.access !== "authorized") return contextResult;

    const context = contextResult.value;
    const provider = this.options.configuredProvider;
    const cacheKeyString = this.options.cache.overviewKey({
      merchantId,
      periodKey: interval.periodKey,
      contextFingerprint: context.contextFingerprint,
      providerMode: provider.mode,
      model: provider.model,
      contextSchemaVersion: context.contextSchemaVersion,
      promptTemplateVersion: context.promptTemplateVersion,
    });

    const cached = await this.options.cache.getNarrative(cacheKeyString);
    if (cached) {
      this.options.telemetry.recordCacheHit();
      return {
        access: "authorized",
        role: contextResult.role,
        value: insightsOverviewResponseSchema.parse({
          context,
          narrative: cached.narrative,
          freshness: {
            sourceDataAt: context.sourceDataAt,
            generatedAt: cached.narrative.generatedAt,
            expiresAt: cached.expiresAt,
            cacheHit: true,
            stale: Date.parse(cached.expiresAt) <= Date.now(),
          },
        }),
      };
    }

    const dbSnapshotKey = computeSnapshotCacheKey({
      merchantId,
      currency: "USD",
      periodKey: interval.periodKey,
      contextFingerprint: context.contextFingerprint,
      contextSchemaVersion: context.contextSchemaVersion,
      promptTemplateVersion: context.promptTemplateVersion,
      providerMode: provider.mode,
      model: provider.model,
    });
    const dbSnapshot = await this.options.repository.findSnapshotByCacheKey(
      merchantId,
      dbSnapshotKey,
    );
    if (
      dbSnapshot &&
      dbSnapshot.status === "ready" &&
      dbSnapshot.narrative &&
      dbSnapshot.expiresAt.getTime() > currentNow.getTime()
    ) {
      this.options.telemetry.recordCacheHit();
      const remainingSeconds = Math.max(
        10,
        Math.floor((dbSnapshot.expiresAt.getTime() - currentNow.getTime()) / 1_000),
      );
      await this.options.cache.setNarrative(cacheKeyString, dbSnapshot.narrative, remainingSeconds);
      return {
        access: "authorized",
        role: contextResult.role,
        value: insightsOverviewResponseSchema.parse({
          context,
          narrative: dbSnapshot.narrative,
          freshness: {
            sourceDataAt: context.sourceDataAt,
            generatedAt: dbSnapshot.narrative.generatedAt,
            expiresAt: dbSnapshot.expiresAt.toISOString(),
            cacheHit: true,
            stale: false,
          },
        }),
      };
    }

    this.options.telemetry.recordCacheMiss();

    const existingPromise = this.inFlightOverview.get(cacheKeyString);
    if (existingPromise) {
      const value = await existingPromise;
      return { access: "authorized", role: contextResult.role, value };
    }

    const computePromise = (async (): Promise<InsightsOverviewResponse> => {
      const lock = await this.options.cache.acquireStampedeLock(cacheKeyString);
      try {
        if (!lock.acquired && !lock.degraded) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          const retried = await this.options.cache.getNarrative(cacheKeyString);
          if (retried) {
            return insightsOverviewResponseSchema.parse({
              context,
              narrative: retried.narrative,
              freshness: {
                sourceDataAt: context.sourceDataAt,
                generatedAt: retried.narrative.generatedAt,
                expiresAt: retried.expiresAt,
                cacheHit: true,
                stale: Date.parse(retried.expiresAt) <= Date.now(),
              },
            });
          }
        }

        const outcome = await provider.generateOverview(context, signal);
        const durationMs = Date.now() - startMs;
        this.options.telemetry.recordGeneration({
          durationMs,
          status: outcome.response.status,
          fallbackUsed: outcome.fallbackUsed,
          validationFailed: outcome.validationFailureReason !== null,
          usage: outcome.response.usage,
        });

        const ttlSeconds = outcome.fallbackUsed
          ? Math.min(30, this.options.cacheTtlSeconds)
          : this.options.cacheTtlSeconds;
        const expiresAt = await this.options.cache.setNarrative(
          cacheKeyString,
          outcome.response,
          ttlSeconds,
        );

        if (!outcome.fallbackUsed) {
          await this.options.repository
            .saveReadySnapshot({
              merchantId,
              periodKey: interval.periodKey,
              periodStart: interval.start,
              periodEnd: interval.end,
              context,
              narrative: outcome.response,
              providerMode: provider.mode,
              model: provider.model,
              expiresAt: new Date(expiresAt),
            })
            .catch((error: unknown) => {
              logSanitizedError(this.options.logger, "Failed to persist insight snapshot", error);
            });
        }

        this.options.logger.info(
          {
            periodKey: interval.periodKey,
            providerMode: provider.mode,
            authoritativeProvider: outcome.response.authoritativeProvider,
            fallbackUsed: outcome.fallbackUsed,
            durationMs,
          },
          "Generated financial insights overview",
        );

        return insightsOverviewResponseSchema.parse({
          context,
          narrative: outcome.response,
          freshness: {
            sourceDataAt: context.sourceDataAt,
            generatedAt: outcome.response.generatedAt,
            expiresAt,
            cacheHit: false,
            stale: false,
          },
        });
      } finally {
        if (lock.acquired) {
          await this.options.cache.releaseStampedeLock(cacheKeyString, lock.token);
        }
        this.inFlightOverview.delete(cacheKeyString);
      }
    })();

    this.inFlightOverview.set(cacheKeyString, computePromise);
    const value = await computePromise;
    return { access: "authorized", role: contextResult.role, value };
  }

  async askQuestion(
    userId: string,
    merchantId: string,
    request: InsightsAskRequest,
    signal?: AbortSignal,
  ): Promise<InsightsAccessResult<InsightsAskResponse>> {
    const startMs = Date.now();
    const currentNow = this.now();
    const question = request.question.trim().slice(0, this.options.maxQuestionLength);
    const interval = resolveInsightsInterval(request, currentNow);
    const contextResult = await this.options.repository.loadContextForMember(
      userId,
      merchantId,
      interval,
      currentNow,
    );
    if (contextResult.access !== "authorized") return contextResult;

    const context = contextResult.value;
    const provider = this.options.configuredProvider;
    const cacheKeyString = this.options.cache.questionKey({
      merchantId,
      periodKey: interval.periodKey,
      contextFingerprint: context.contextFingerprint,
      providerMode: provider.mode,
      model: provider.model,
      question,
      contextSchemaVersion: context.contextSchemaVersion,
      promptTemplateVersion: context.promptTemplateVersion,
    });

    const cached = await this.options.cache.getNarrative(cacheKeyString);
    if (cached) {
      this.options.telemetry.recordCacheHit();
      return {
        access: "authorized",
        role: contextResult.role,
        value: insightsAskResponseSchema.parse({
          merchantId,
          currency: context.currency,
          interval: context.analysis.interval,
          facts: context.facts,
          anomalies: context.anomalies,
          insights: context.insights,
          narrative: cached.narrative,
          freshness: {
            sourceDataAt: context.sourceDataAt,
            generatedAt: cached.narrative.generatedAt,
            expiresAt: cached.expiresAt,
            cacheHit: true,
            stale: false,
          },
        }),
      };
    }

    this.options.telemetry.recordCacheMiss();

    const existingPromise = this.inFlightAsk.get(cacheKeyString);
    if (existingPromise) {
      const value = await existingPromise;
      return { access: "authorized", role: contextResult.role, value };
    }

    const computePromise = (async (): Promise<InsightsAskResponse> => {
      try {
        const outcome = await provider.answerQuestion(context, question, signal);
        const durationMs = Date.now() - startMs;
        this.options.telemetry.recordGeneration({
          durationMs,
          status: outcome.response.status,
          fallbackUsed: outcome.fallbackUsed,
          validationFailed: outcome.validationFailureReason !== null,
          usage: outcome.response.usage,
        });

        const askTtl = outcome.fallbackUsed ? 20 : Math.min(60, this.options.cacheTtlSeconds);
        const expiresAt = await this.options.cache.setNarrative(
          cacheKeyString,
          outcome.response,
          askTtl,
        );

        this.options.logger.info(
          {
            periodKey: interval.periodKey,
            providerMode: provider.mode,
            authoritativeProvider: outcome.response.authoritativeProvider,
            status: outcome.response.status,
            fallbackUsed: outcome.fallbackUsed,
            durationMs,
          },
          "Answered financial insights question",
        );

        return insightsAskResponseSchema.parse({
          merchantId,
          currency: context.currency,
          interval: context.analysis.interval,
          facts: context.facts,
          anomalies: context.anomalies,
          insights: context.insights,
          narrative: outcome.response,
          freshness: {
            sourceDataAt: context.sourceDataAt,
            generatedAt: outcome.response.generatedAt,
            expiresAt,
            cacheHit: false,
            stale: false,
          },
        });
      } finally {
        this.inFlightAsk.delete(cacheKeyString);
      }
    })();

    this.inFlightAsk.set(cacheKeyString, computePromise);
    const value = await computePromise;
    return { access: "authorized", role: contextResult.role, value };
  }

  async requestRefresh(
    userId: string,
    merchantId: string,
    request: InsightsRefreshRequest,
  ): Promise<InsightsAccessResult<InsightsRefreshResponse>> {
    const auth = await this.options.repository.authorizeMember(userId, merchantId);
    if (auth.access === "not_found") return { access: "not_found" };
    if (auth.access === "suspended") return { access: "suspended" };
    if (auth.role !== "owner" && auth.role !== "admin") {
      return { access: "forbidden" };
    }

    const currentNow = this.now();
    const interval = resolveInsightsInterval(request, currentNow);
    const refreshFlightKey = `${merchantId}:${interval.periodKey}`;
    const existingRefresh = this.inFlightRefresh.get(refreshFlightKey);
    if (existingRefresh) {
      return {
        access: "authorized",
        role: auth.role,
        value: await existingRefresh,
      };
    }

    const executeRefreshRequest = async (): Promise<InsightsRefreshResponse> => {
      const context = await this.options.repository.loadContextForActiveMerchant(
        merchantId,
        interval,
        currentNow,
      );
      if (!context) {
        throw new Error("Merchant became unavailable during refresh");
      }

      const provider = this.options.configuredProvider;
      const expiresAt = new Date(currentNow.getTime() + this.options.cacheTtlSeconds * 1_000);

      await this.options.repository.markSnapshotPending({
        merchantId,
        periodKey: interval.periodKey,
        periodStart: interval.start,
        periodEnd: interval.end,
        contextFingerprint: context.contextFingerprint,
        providerMode: provider.mode,
        model: provider.model,
        sourceDataAt: currentNow,
        expiresAt,
      });

      if (this.options.jobEnqueuer) {
        try {
          const jobId = await this.options.jobEnqueuer.enqueueRefresh({
            merchantId,
            currency: "USD",
            preset: request.preset,
            start: request.start,
            end: request.end,
            trigger: "manual",
            periodKey: interval.periodKey,
            providerMode: provider.mode,
          });
          return insightsRefreshResponseSchema.parse({
            queued: true,
            mode: "async",
            snapshotStatus: "pending",
            jobId: jobId ?? null,
            contextFingerprint: context.contextFingerprint,
            generatedAt: null,
          });
        } catch (error) {
          logSanitizedError(
            this.options.logger,
            "Background refresh enqueue failed; executing deterministic synchronous refresh",
            error,
          );
        }
      }

      const rulesOutcome = await this.options.rulesProvider.generateOverview(context);
      await this.options.repository.saveReadySnapshot({
        merchantId,
        periodKey: interval.periodKey,
        periodStart: interval.start,
        periodEnd: interval.end,
        context,
        narrative: rulesOutcome.response,
        providerMode: "rules",
        model: null,
        expiresAt,
      });
      const cacheKey = this.options.cache.overviewKey({
        merchantId,
        periodKey: interval.periodKey,
        contextFingerprint: context.contextFingerprint,
        providerMode: "rules",
        model: null,
      });
      await this.options.cache.setNarrative(cacheKey, rulesOutcome.response);

      return insightsRefreshResponseSchema.parse({
        queued: false,
        mode: "sync_fallback",
        snapshotStatus: "ready",
        jobId: null,
        contextFingerprint: context.contextFingerprint,
        generatedAt: rulesOutcome.response.generatedAt,
      });
    };

    const promise = executeRefreshRequest().finally(() => {
      this.inFlightRefresh.delete(refreshFlightKey);
    });
    this.inFlightRefresh.set(refreshFlightKey, promise);
    try {
      return {
        access: "authorized",
        role: auth.role,
        value: await promise,
      };
    } catch {
      return { access: "not_found" };
    }
  }

  async executeRefreshJob(
    payload: {
      merchantId: string;
      preset?: "7d" | "30d" | "90d" | undefined;
      start?: string | undefined;
      end?: string | undefined;
      trigger: "manual" | "scheduled";
    },
    signal?: AbortSignal,
  ): Promise<{ outcome: "skipped_inactive" | "completed"; fallbackUsed: boolean }> {
    const currentNow = this.now();
    const selection: InsightsPeriodSelection = {
      preset: payload.preset,
      start: payload.start,
      end: payload.end,
    };
    const interval = resolveInsightsInterval(selection, currentNow);
    const context = await this.options.repository.loadContextForActiveMerchant(
      payload.merchantId,
      interval,
      currentNow,
    );
    if (!context) {
      return { outcome: "skipped_inactive", fallbackUsed: false };
    }

    // Scheduled sweeps run deterministic rules analysis only, never burning external LLM quotas.
    const provider =
      payload.trigger === "scheduled"
        ? this.options.rulesProvider
        : this.options.configuredProvider;

    const cacheKey = computeSnapshotCacheKey({
      merchantId: payload.merchantId,
      currency: "USD",
      periodKey: interval.periodKey,
      contextFingerprint: context.contextFingerprint,
      contextSchemaVersion: context.contextSchemaVersion,
      promptTemplateVersion: context.promptTemplateVersion,
      providerMode: provider.mode,
      model: provider.model,
    });

    try {
      const result = await provider.generateOverview(context, signal);
      const effectiveMode = result.fallbackUsed ? "rules" : provider.mode;
      const effectiveModel = result.fallbackUsed ? null : provider.model;
      const expiresAt = new Date(currentNow.getTime() + this.options.cacheTtlSeconds * 1_000);

      if (result.fallbackUsed && provider.mode !== "rules") {
        await this.options.repository
          .markSnapshotFailed(
            payload.merchantId,
            cacheKey,
            result.fallbackReason ?? "provider_fallback",
          )
          .catch(() => undefined);
      }

      await this.options.repository.saveReadySnapshot({
        merchantId: payload.merchantId,
        periodKey: interval.periodKey,
        periodStart: interval.start,
        periodEnd: interval.end,
        context,
        narrative: result.response,
        providerMode: effectiveMode,
        model: effectiveModel,
        expiresAt,
      });

      const redisKey = this.options.cache.overviewKey({
        merchantId: payload.merchantId,
        periodKey: interval.periodKey,
        contextFingerprint: context.contextFingerprint,
        providerMode: effectiveMode,
        model: effectiveModel,
      });
      await this.options.cache.setNarrative(redisKey, result.response);
      this.options.telemetry.recordBackgroundRefresh();

      return { outcome: "completed", fallbackUsed: result.fallbackUsed };
    } catch (error) {
      await this.options.repository
        .markSnapshotFailed(payload.merchantId, cacheKey, "refresh_failed")
        .catch(() => undefined);
      throw error;
    }
  }

  async getStatus(
    userId: string,
    merchantId: string,
  ): Promise<InsightsAccessResult<InsightsStatusResponse>> {
    const auth = await this.options.repository.authorizeMember(userId, merchantId);
    if (auth.access === "not_found") return { access: "not_found" };
    if (auth.access === "suspended") return { access: "suspended" };

    const provider = this.options.configuredProvider;
    const [health, latestSnapshot, queueHealthy] = await Promise.all([
      provider.checkHealth(),
      this.options.repository.findLatestSnapshotForMerchant(merchantId),
      this.options.jobEnqueuer?.isHealthy
        ? this.options.jobEnqueuer.isHealthy().catch(() => false)
        : Promise.resolve(true),
    ]);

    this.options.telemetry.recordProviderAvailability(health.available);
    const metrics = this.options.telemetry.snapshot();

    return {
      access: "authorized",
      role: auth.role!,
      value: insightsStatusResponseSchema.parse({
        merchantId,
        configuredProvider: provider.mode,
        model: provider.model,
        providerAvailable: health.available,
        providerReason: health.reason,
        snapshotStatus: latestSnapshot ? latestSnapshot.status : "none",
        lastSourceDataAt: latestSnapshot ? latestSnapshot.sourceDataAt.toISOString() : null,
        lastGeneratedAt: latestSnapshot?.generatedAt
          ? latestSnapshot.generatedAt.toISOString()
          : null,
        lastExpiresAt: latestSnapshot ? latestSnapshot.expiresAt.toISOString() : null,
        queueHealthy,
        metrics: {
          requestsTotal: metrics.requestsTotal,
          cacheHits: metrics.cacheHits,
          cacheMisses: metrics.cacheMisses,
          validationFailures: metrics.validationFailures,
          fallbackCount: metrics.fallbackCount,
          rateLimitRejections: metrics.rateLimitRejections,
          backgroundRefreshes: metrics.backgroundRefreshes,
        },
      }),
    };
  }
}
