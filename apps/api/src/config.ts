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
    PAYMENT_PROVIDER: z.enum(["simulator", "stripe"]).default("simulator"),
    /** @deprecated Prefer PAYMENT_PROVIDER=stripe. Retained for compatibility. */
    STRIPE_ENABLED: booleanFlag(false),
    STRIPE_SECRET_KEY: optionalString(),
    STRIPE_WEBHOOK_SECRET: optionalString(),
    STRIPE_ACCOUNT_ID: optionalString(z.string().regex(/^acct_[A-Za-z0-9]+$/)),
    STRIPE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
    STRIPE_NETWORK_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
    STRIPE_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(30).max(600).default(300),
    SIMULATOR_WEBHOOK_SECRET: optionalString(z.string().min(32)),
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
    if (config.PAYMENT_PROVIDER !== "stripe") return;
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
  });

export type AppConfig = z.infer<typeof envSchema>;

export function parseEnv(environment: NodeJS.ProcessEnv): AppConfig {
  return envSchema.parse(environment);
}
