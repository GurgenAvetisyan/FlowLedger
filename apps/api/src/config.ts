import { z } from "zod";

const duration = (defaultValue: number) =>
  z.coerce.number().int().positive().max(60_000).default(defaultValue);

const boundedCount = (defaultValue: number) =>
  z.coerce.number().int().nonnegative().max(20).default(defaultValue);

const booleanFlag = (defaultValue: boolean) =>
  z
    .enum(["true", "false"])
    .default(String(defaultValue) as "true" | "false")
    .transform((value) => value === "true");

const optionalString = (schema: z.ZodString = z.string()) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

const trustProxy = z
  .string()
  .default("false")
  .transform((value, context): boolean | number => {
    if (value === "false") return false;
    const hops = Number(value);
    if (Number.isInteger(hops) && hops >= 0 && hops <= 10) return hops;
    context.addIssue({
      code: "custom",
      message: "TRUST_PROXY must be false or an exact hop count",
    });
    return z.NEVER;
  });

const urlWithProtocol = (protocols: readonly string[], label: string) =>
  z
    .string()
    .url()
    .refine((value) => protocols.includes(new URL(value).protocol), {
      message: `${label} must use ${protocols.join(" or ")}`,
    });

function isLocalEndpointHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1" ||
    normalized === "ollama" ||
    normalized.endsWith(".internal")
  );
}

const ollamaEndpointUrl = (label: string) =>
  z
    .string()
    .url()
    .refine((value) => {
      const parsed = new URL(value);
      if (parsed.username || parsed.password) return false;
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      return isLocalEndpointHost(parsed.hostname);
    }, `${label} must target a local or internal Ollama host without embedded credentials`);

const aiEndpointUrl = (label: string) =>
  z
    .string()
    .url()
    .refine((value) => {
      const parsed = new URL(value);
      if (parsed.username || parsed.password) return false;
      if (parsed.protocol === "https:") return true;
      if (parsed.protocol === "http:") return isLocalEndpointHost(parsed.hostname);
      return false;
    }, `${label} must use https (or http only for local/internal development endpoints) without embedded credentials`);

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    API_PORT: z.coerce.number().int().positive().max(65535).default(3001),
    DATABASE_URL: urlWithProtocol(["postgres:", "postgresql:"], "DATABASE_URL"),
    REDIS_URL: urlWithProtocol(["redis:", "rediss:"], "REDIS_URL"),
    CORS_ORIGINS: z
      .string()
      .default("")
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0),
      )
      .refine(
        (origins) =>
          origins.every((origin) => {
            try {
              const parsed = new URL(origin);
              return (
                (parsed.protocol === "http:" || parsed.protocol === "https:") &&
                parsed.origin === origin
              );
            } catch {
              return false;
            }
          }),
        { message: "CORS_ORIGINS must contain HTTP(S) origins" },
      ),
    DB_CONNECTION_TIMEOUT_MS: duration(5_000),
    DB_QUERY_TIMEOUT_MS: duration(5_000),
    DB_STATEMENT_TIMEOUT_MS: duration(5_000),
    REDIS_CONNECT_TIMEOUT_MS: duration(2_000),
    REDIS_PING_TIMEOUT_MS: duration(1_000),
    REDIS_RECONNECT_MAX_ATTEMPTS: boundedCount(5),
    REDIS_RECONNECT_BASE_DELAY_MS: duration(100),
    REDIS_RECONNECT_MAX_DELAY_MS: duration(2_000),
    REDIS_OPERATION_TIMEOUT_MS: duration(1_000),
    SESSION_SECRET: z.string().min(32),
    SESSION_TTL_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(30 * 24 * 60 * 60 * 1_000)
      .default(8 * 60 * 60 * 1_000),
    TRUST_PROXY: trustProxy,
    LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(60 * 60 * 1_000)
      .default(15 * 60 * 1_000),
    LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000).default(10),
    CHECKOUT_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(60 * 60 * 1_000)
      .default(60_000),
    CHECKOUT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000).default(60),
    READINESS_TIMEOUT_MS: duration(1_000),
    SHUTDOWN_TIMEOUT_MS: duration(10_000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    PAYMENT_PROVIDER: z.enum(["simulator", "stripe", "crypto"]).default("simulator"),
    /** @deprecated Prefer PAYMENT_PROVIDER=stripe. Retained for compatibility. */
    STRIPE_ENABLED: booleanFlag(false),
    STRIPE_SECRET_KEY: optionalString(),
    STRIPE_WEBHOOK_SECRET: optionalString(),
    STRIPE_ACCOUNT_ID: optionalString(z.string().regex(/^acct_[A-Za-z0-9]+$/)),
    STRIPE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
    STRIPE_NETWORK_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
    STRIPE_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(30).max(600).default(300),
    SIMULATOR_WEBHOOK_SECRET: optionalString(z.string().min(32)),
    CRYPTO_RPC_URL: optionalString(urlWithProtocol(["http:", "https:"], "CRYPTO_RPC_URL")),
    CRYPTO_CHAIN_ID: z.coerce.bigint().default(31337n),
    CRYPTO_CHAIN_INSTANCE_ID: optionalString(z.string().regex(/^flchain_[A-Za-z0-9_-]{8,120}$/)),
    CRYPTO_TOKEN_ADDRESS: optionalString(z.string().regex(/^0x[a-fA-F0-9]{40}$/)),
    CRYPTO_REQUIRED_CONFIRMATIONS: z.coerce.number().int().min(1).max(64).default(3),
    CRYPTO_RPC_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(8_000),
    CRYPTO_DEMO_FUNDING_ENABLED: booleanFlag(false),
    CRYPTO_DEMO_PRIVATE_KEY: optionalString(z.string().regex(/^0x[a-fA-F0-9]{64}$/)),
    JOB_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
    JOB_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
    JOB_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
    JOB_BACKOFF_MS: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
    JOB_PRODUCER_TIMEOUT_MS: duration(1_000),
    JOB_RECONCILE_SWEEP_EVERY_MS: z.coerce
      .number()
      .int()
      .min(5_000)
      .max(15 * 60 * 1_000)
      .default(60_000),
    JOB_CHECKOUT_EXPIRE_EVERY_MS: z.coerce
      .number()
      .int()
      .min(5_000)
      .max(15 * 60 * 1_000)
      .default(60_000),
    JOB_FEE_SYNC_EVERY_MS: z.coerce
      .number()
      .int()
      .min(30_000)
      .max(60 * 60 * 1_000)
      .default(300_000),
    JOB_REMOVE_ON_COMPLETE: z.coerce.number().int().min(10).max(5_000).default(100),
    JOB_REMOVE_ON_FAIL: z.coerce.number().int().min(10).max(5_000).default(500),
    JOB_LOCK_DURATION_MS: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
    JOB_STALLED_INTERVAL_MS: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
    JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED: booleanFlag(false),
    INSIGHTS_PROVIDER: z.enum(["rules", "ollama", "openai_compatible"]).default("rules"),
    INSIGHTS_CACHE_TTL_SECONDS: z.coerce.number().int().min(10).max(3_600).default(300),
    INSIGHTS_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
    INSIGHTS_MAX_QUESTION_LENGTH: z.coerce.number().int().min(50).max(1_000).default(1_000),
    INSIGHTS_USER_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(60 * 60 * 1_000)
      .default(60_000),
    INSIGHTS_USER_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000).default(30),
    INSIGHTS_MERCHANT_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(60 * 60 * 1_000)
      .default(60_000),
    INSIGHTS_MERCHANT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000).default(60),
    INSIGHTS_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
    INSIGHTS_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(128).max(2_048).default(600),
    INSIGHTS_CONTEXT_TOKENS: z.coerce.number().int().min(1_024).max(16_384).default(4_096),
    INSIGHTS_REFRESH_EVERY_MS: z.coerce
      .number()
      .int()
      .min(30_000)
      .max(60 * 60 * 1_000)
      .default(300_000),
    INSIGHTS_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(5).default(1),
    OPERATIONS_AGENT_PROVIDER: z.enum(["rules", "ollama", "openai_compatible"]).default("rules"),
    OPERATIONS_AGENT_MODEL: optionalString(z.string().trim().min(1).max(120)),
    OPERATIONS_AGENT_MAX_ITERATIONS: z.coerce.number().int().min(1).max(12).default(6),
    OPERATIONS_AGENT_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(20).default(8),
    OPERATIONS_AGENT_MAX_PARALLEL_TOOLS: z.coerce.number().int().min(1).max(4).default(2),
    OPERATIONS_AGENT_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(180_000).default(120_000),
    OPERATIONS_AGENT_PROVIDER_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(2_000)
      .max(120_000)
      .default(45_000),
    OPERATIONS_AGENT_MAX_QUESTION_LENGTH: z.coerce.number().int().min(50).max(1_000).default(1_000),
    OPERATIONS_AGENT_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
    OPERATIONS_AGENT_OPERATOR_CONCURRENCY: z.coerce.number().int().min(1).max(5).default(1),
    OPERATIONS_AGENT_OWNERSHIP_LEASE_MS: z.coerce
      .number()
      .int()
      .min(5_000)
      .max(120_000)
      .default(30_000),
    AI_PROVIDER_SHARED_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
    OPERATIONS_AGENT_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(60 * 60 * 1_000)
      .default(60_000),
    OPERATIONS_AGENT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(500).default(20),
    OPERATIONS_AGENT_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
    APP_BUILD_COMMIT: optionalString(
      z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9._-]{4,64}$/, "APP_BUILD_COMMIT must be a valid revision identifier"),
    ),
    APP_DEPLOYED_AT: optionalString(z.string().datetime({ offset: true })),
    OLLAMA_BASE_URL: optionalString(ollamaEndpointUrl("OLLAMA_BASE_URL")),
    OLLAMA_MODEL: optionalString(z.string().trim().min(1).max(120)),
    OPENAI_COMPATIBLE_BASE_URL: optionalString(aiEndpointUrl("OPENAI_COMPATIBLE_BASE_URL")),
    OPENAI_COMPATIBLE_MODEL: optionalString(z.string().trim().min(1).max(120)),
    OPENAI_COMPATIBLE_API_KEY: optionalString(z.string().trim().min(1).max(512)),
    PUBLIC_APP_URL: optionalString(
      z
        .string()
        .url()
        .refine((value) => {
          const parsed = new URL(value);
          return (
            (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === value
          );
        }, "PUBLIC_APP_URL must be an HTTP(S) origin without a path"),
    ),
    OBSERVABILITY_ENABLED: booleanFlag(false),
    METRICS_HOST: z
      .string()
      .default("0.0.0.0")
      .refine((value) => value.length > 0 && value.length <= 253, "METRICS_HOST is invalid"),
    METRICS_PORT: z.coerce.number().int().positive().max(65535).default(9464),
    OTEL_EXPORTER_OTLP_ENDPOINT: optionalString(
      urlWithProtocol(["http:", "https:"], "OTEL_EXPORTER_OTLP_ENDPOINT"),
    ),
    OTEL_SERVICE_NAME: optionalString(z.string().trim().min(1).max(120)),
  })
  .transform((config) => {
    const paymentProvider =
      config.STRIPE_ENABLED && config.PAYMENT_PROVIDER === "simulator"
        ? ("stripe" as const)
        : config.PAYMENT_PROVIDER;
    return {
      ...config,
      PAYMENT_PROVIDER: paymentProvider,
    };
  })
  .superRefine((config, context) => {
    if (!config.PUBLIC_APP_URL) {
      context.addIssue({
        code: "custom",
        path: ["PUBLIC_APP_URL"],
        message: "PUBLIC_APP_URL is required for checkout redirects",
      });
    }
    if (config.PAYMENT_PROVIDER === "stripe") {
      if (!config.STRIPE_SECRET_KEY) {
        context.addIssue({
          code: "custom",
          path: ["STRIPE_SECRET_KEY"],
          message: "STRIPE_SECRET_KEY is required when PAYMENT_PROVIDER=stripe",
        });
      } else if (!config.STRIPE_SECRET_KEY.startsWith("sk_test_")) {
        context.addIssue({
          code: "custom",
          path: ["STRIPE_SECRET_KEY"],
          message: "Only Stripe test-mode secret keys are accepted",
        });
      }
      if (!config.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) {
        context.addIssue({
          code: "custom",
          path: ["STRIPE_WEBHOOK_SECRET"],
          message: "A Stripe webhook signing secret is required when PAYMENT_PROVIDER=stripe",
        });
      }
    }
    if (config.PAYMENT_PROVIDER === "crypto") {
      if (config.CRYPTO_CHAIN_ID !== 31337n) {
        context.addIssue({
          code: "custom",
          path: ["CRYPTO_CHAIN_ID"],
          message: "Only local chain ID 31337 is supported for crypto mode",
        });
      }
      if (!config.CRYPTO_RPC_URL) {
        context.addIssue({
          code: "custom",
          path: ["CRYPTO_RPC_URL"],
          message: "CRYPTO_RPC_URL is required when PAYMENT_PROVIDER=crypto",
        });
      } else {
        try {
          const host = new URL(config.CRYPTO_RPC_URL).hostname;
          const allowed =
            host === "anvil" ||
            host === "localhost" ||
            host === "127.0.0.1" ||
            host.endsWith(".internal");
          if (!allowed) {
            context.addIssue({
              code: "custom",
              path: ["CRYPTO_RPC_URL"],
              message: "CRYPTO_RPC_URL must target the local Anvil host allowlist",
            });
          }
        } catch {
          context.addIssue({
            code: "custom",
            path: ["CRYPTO_RPC_URL"],
            message: "CRYPTO_RPC_URL must be a valid URL",
          });
        }
      }
      if (!config.CRYPTO_CHAIN_INSTANCE_ID) {
        context.addIssue({
          code: "custom",
          path: ["CRYPTO_CHAIN_INSTANCE_ID"],
          message: "CRYPTO_CHAIN_INSTANCE_ID is required when PAYMENT_PROVIDER=crypto",
        });
      }
      if (!config.CRYPTO_TOKEN_ADDRESS) {
        context.addIssue({
          code: "custom",
          path: ["CRYPTO_TOKEN_ADDRESS"],
          message: "CRYPTO_TOKEN_ADDRESS is required when PAYMENT_PROVIDER=crypto",
        });
      }
      if (config.CRYPTO_DEMO_FUNDING_ENABLED && !config.CRYPTO_DEMO_PRIVATE_KEY) {
        context.addIssue({
          code: "custom",
          path: ["CRYPTO_DEMO_PRIVATE_KEY"],
          message: "CRYPTO_DEMO_PRIVATE_KEY is required when demo funding is enabled",
        });
      }
      if (
        config.CRYPTO_DEMO_FUNDING_ENABLED &&
        config.CRYPTO_DEMO_PRIVATE_KEY &&
        config.CRYPTO_DEMO_PRIVATE_KEY.toLowerCase() !==
          "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
      ) {
        context.addIssue({
          code: "custom",
          path: ["CRYPTO_DEMO_PRIVATE_KEY"],
          message: "Demo funding may only use the well-known local Anvil account #0 private key",
        });
      }
    }
    if (config.INSIGHTS_PROVIDER === "ollama") {
      if (!config.OLLAMA_BASE_URL) {
        context.addIssue({
          code: "custom",
          path: ["OLLAMA_BASE_URL"],
          message: "OLLAMA_BASE_URL is required when INSIGHTS_PROVIDER=ollama",
        });
      }
      if (!config.OLLAMA_MODEL) {
        context.addIssue({
          code: "custom",
          path: ["OLLAMA_MODEL"],
          message: "OLLAMA_MODEL is required when INSIGHTS_PROVIDER=ollama",
        });
      }
    }
    if (config.INSIGHTS_PROVIDER === "openai_compatible") {
      if (!config.OPENAI_COMPATIBLE_BASE_URL) {
        context.addIssue({
          code: "custom",
          path: ["OPENAI_COMPATIBLE_BASE_URL"],
          message:
            "OPENAI_COMPATIBLE_BASE_URL is required when INSIGHTS_PROVIDER=openai_compatible",
        });
      }
      if (!config.OPENAI_COMPATIBLE_MODEL) {
        context.addIssue({
          code: "custom",
          path: ["OPENAI_COMPATIBLE_MODEL"],
          message: "OPENAI_COMPATIBLE_MODEL is required when INSIGHTS_PROVIDER=openai_compatible",
        });
      }
      if (!config.OPENAI_COMPATIBLE_API_KEY) {
        context.addIssue({
          code: "custom",
          path: ["OPENAI_COMPATIBLE_API_KEY"],
          message: "OPENAI_COMPATIBLE_API_KEY is required when INSIGHTS_PROVIDER=openai_compatible",
        });
      }
    }
    if (config.OPERATIONS_AGENT_PROVIDER === "ollama") {
      if (!config.OLLAMA_BASE_URL) {
        context.addIssue({
          code: "custom",
          path: ["OLLAMA_BASE_URL"],
          message: "OLLAMA_BASE_URL is required when OPERATIONS_AGENT_PROVIDER=ollama",
        });
      }
      if (!config.OPERATIONS_AGENT_MODEL && !config.OLLAMA_MODEL) {
        context.addIssue({
          code: "custom",
          path: ["OPERATIONS_AGENT_MODEL"],
          message:
            "OPERATIONS_AGENT_MODEL or OLLAMA_MODEL is required when OPERATIONS_AGENT_PROVIDER=ollama",
        });
      }
    }
    if (config.OPERATIONS_AGENT_PROVIDER === "openai_compatible") {
      if (!config.OPENAI_COMPATIBLE_BASE_URL) {
        context.addIssue({
          code: "custom",
          path: ["OPENAI_COMPATIBLE_BASE_URL"],
          message:
            "OPENAI_COMPATIBLE_BASE_URL is required when OPERATIONS_AGENT_PROVIDER=openai_compatible",
        });
      }
      if (!config.OPERATIONS_AGENT_MODEL && !config.OPENAI_COMPATIBLE_MODEL) {
        context.addIssue({
          code: "custom",
          path: ["OPERATIONS_AGENT_MODEL"],
          message:
            "OPERATIONS_AGENT_MODEL or OPENAI_COMPATIBLE_MODEL is required when OPERATIONS_AGENT_PROVIDER=openai_compatible",
        });
      }
      if (!config.OPENAI_COMPATIBLE_API_KEY) {
        context.addIssue({
          code: "custom",
          path: ["OPENAI_COMPATIBLE_API_KEY"],
          message:
            "OPENAI_COMPATIBLE_API_KEY is required when OPERATIONS_AGENT_PROVIDER=openai_compatible",
        });
      }
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

export function parseEnv(environment: NodeJS.ProcessEnv): AppConfig {
  return envSchema.parse(environment);
}
