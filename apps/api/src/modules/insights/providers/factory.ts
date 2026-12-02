import type { AppConfig } from "../../../config.js";
import type { RedisClientLike } from "../../../redis/client.js";
import {
  CompositeConcurrencyLimiter,
  DistributedConcurrencyLimiter,
} from "../distributed-limiter.js";
import { OllamaInsightsProvider } from "./ollama-provider.js";
import { OpenAiCompatibleInsightsProvider } from "./openai-compatible-provider.js";
import { RulesInsightsProvider } from "./rules-provider.js";
import {
  ConcurrencyLimiter,
  type FinancialInsightsProvider,
  type ProviderConcurrencyLimiter,
} from "./types.js";

export interface InsightsProviderBundle {
  configuredProvider: FinancialInsightsProvider;
  rulesProvider: RulesInsightsProvider;
  limiter: ProviderConcurrencyLimiter;
}

export interface InsightsProviderFactoryOptions {
  redis?: Pick<RedisClientLike, "eval"> | undefined;
  redisOperationTimeoutMs?: number | undefined;
  now?: (() => Date) | undefined;
}

export function createInsightsProviderBundle(
  config: Pick<
    AppConfig,
    | "INSIGHTS_PROVIDER"
    | "INSIGHTS_REQUEST_TIMEOUT_MS"
    | "INSIGHTS_MAX_CONCURRENCY"
    | "INSIGHTS_MAX_OUTPUT_TOKENS"
    | "INSIGHTS_CONTEXT_TOKENS"
    | "OLLAMA_BASE_URL"
    | "OLLAMA_MODEL"
    | "OPENAI_COMPATIBLE_BASE_URL"
    | "OPENAI_COMPATIBLE_MODEL"
    | "OPENAI_COMPATIBLE_API_KEY"
  > & { AI_PROVIDER_SHARED_MAX_CONCURRENCY?: number },
  factoryOptions?: InsightsProviderFactoryOptions | (() => Date),
): InsightsProviderBundle {
  const options: InsightsProviderFactoryOptions =
    typeof factoryOptions === "function" ? { now: factoryOptions } : (factoryOptions ?? {});
  const now = options.now ?? (() => new Date());
  const rulesProvider = new RulesInsightsProvider(now);
  const localLimiter = new ConcurrencyLimiter(config.INSIGHTS_MAX_CONCURRENCY);

  const featureDistributedLimiter =
    options.redis && config.INSIGHTS_PROVIDER !== "rules"
      ? new DistributedConcurrencyLimiter({
          redis: options.redis,
          key: `flowledger:insights:concurrency:${config.INSIGHTS_PROVIDER}`,
          maxConcurrent: config.INSIGHTS_MAX_CONCURRENCY,
          leaseMs: Math.min(config.INSIGHTS_REQUEST_TIMEOUT_MS + 5_000, 125_000),
          operationTimeoutMs: options.redisOperationTimeoutMs ?? 1_500,
          acquireTimeoutMs: Math.min(config.INSIGHTS_REQUEST_TIMEOUT_MS, 5_000),
        })
      : null;

  const sharedProviderLimiter =
    options.redis && config.INSIGHTS_PROVIDER !== "rules"
      ? new DistributedConcurrencyLimiter({
          redis: options.redis,
          key: `flowledger:ai:provider:concurrency:${config.INSIGHTS_PROVIDER}`,
          maxConcurrent:
            config.AI_PROVIDER_SHARED_MAX_CONCURRENCY ?? config.INSIGHTS_MAX_CONCURRENCY,
          leaseMs: Math.min(config.INSIGHTS_REQUEST_TIMEOUT_MS + 5_000, 125_000),
          operationTimeoutMs: options.redisOperationTimeoutMs ?? 1_500,
          acquireTimeoutMs: Math.min(config.INSIGHTS_REQUEST_TIMEOUT_MS, 5_000),
        })
      : null;

  const limiter: ProviderConcurrencyLimiter =
    featureDistributedLimiter && sharedProviderLimiter
      ? new CompositeConcurrencyLimiter(
          localLimiter,
          new CompositeConcurrencyLimiter(featureDistributedLimiter, sharedProviderLimiter),
        )
      : localLimiter;

  if (config.INSIGHTS_PROVIDER === "ollama") {
    return {
      configuredProvider: new OllamaInsightsProvider({
        baseUrl: config.OLLAMA_BASE_URL!,
        model: config.OLLAMA_MODEL!,
        requestTimeoutMs: config.INSIGHTS_REQUEST_TIMEOUT_MS,
        maxOutputTokens: config.INSIGHTS_MAX_OUTPUT_TOKENS,
        contextTokens: config.INSIGHTS_CONTEXT_TOKENS,
        limiter,
        rulesFallback: rulesProvider,
        now,
      }),
      rulesProvider,
      limiter,
    };
  }

  if (config.INSIGHTS_PROVIDER === "openai_compatible") {
    return {
      configuredProvider: new OpenAiCompatibleInsightsProvider({
        baseUrl: config.OPENAI_COMPATIBLE_BASE_URL!,
        model: config.OPENAI_COMPATIBLE_MODEL!,
        apiKey: config.OPENAI_COMPATIBLE_API_KEY!,
        requestTimeoutMs: config.INSIGHTS_REQUEST_TIMEOUT_MS,
        maxOutputTokens: config.INSIGHTS_MAX_OUTPUT_TOKENS,
        limiter,
        rulesFallback: rulesProvider,
        now,
      }),
      rulesProvider,
      limiter,
    };
  }

  return {
    configuredProvider: rulesProvider,
    rulesProvider,
    limiter,
  };
}
