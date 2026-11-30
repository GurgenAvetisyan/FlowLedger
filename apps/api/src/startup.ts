import { createApp } from "./app.js";
import type { AppConfig } from "./config.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./logger.js";
import { createRedis } from "./redis/client.js";
import { createRuntime } from "./runtime.js";

export function createProductionRuntime(config: AppConfig) {
  const logger = createLogger(config.LOG_LEVEL);
  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });
  const redis = createRedis(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    pingTimeoutMs: config.REDIS_PING_TIMEOUT_MS,
    reconnectMaxAttempts: config.REDIS_RECONNECT_MAX_ATTEMPTS,
    reconnectBaseDelayMs: config.REDIS_RECONNECT_BASE_DELAY_MS,
    reconnectMaxDelayMs: config.REDIS_RECONNECT_MAX_DELAY_MS,
    logger,
  });
  const app = createApp({
    readiness: { postgres: database.check, redis: redis.check },
    logger,
    corsOrigins: config.CORS_ORIGINS,
    readinessTimeoutMs: config.READINESS_TIMEOUT_MS,
  });

  return {
    logger,
    runtime: createRuntime({
      app,
      port: config.API_PORT,
      shutdownTimeoutMs: config.SHUTDOWN_TIMEOUT_MS,
      logger,
      database,
      redis,
    }),
  };
}
