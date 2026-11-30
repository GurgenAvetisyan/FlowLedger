import { z } from "zod";

const duration = (defaultValue: number) =>
  z.coerce.number().int().positive().max(60_000).default(defaultValue);

const boundedCount = (defaultValue: number) =>
  z.coerce.number().int().nonnegative().max(20).default(defaultValue);

const urlWithProtocol = (protocols: readonly string[], label: string) =>
  z
    .string()
    .url()
    .refine((value) => protocols.includes(new URL(value).protocol), {
      message: `${label} must use ${protocols.join(" or ")}`,
    });

const envSchema = z.object({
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
  READINESS_TIMEOUT_MS: duration(1_000),
  SHUTDOWN_TIMEOUT_MS: duration(10_000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type AppConfig = z.infer<typeof envSchema>;

export function parseEnv(environment: NodeJS.ProcessEnv): AppConfig {
  return envSchema.parse(environment);
}
