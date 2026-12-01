import { pino, type Logger } from "pino";

const redactedPaths = [
  "password",
  "*.password",
  "passwordHash",
  "*.passwordHash",
  "csrfToken",
  "*.csrfToken",
  "authorization",
  "*.authorization",
  "cookie",
  "*.cookie",
  "DATABASE_URL",
  "REDIS_URL",
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers['idempotency-key']",
  "idempotencyKey",
  "*.idempotencyKey",
  "publicToken",
  "*.publicToken",
  "customerEmail",
  "*.customerEmail",
];

export function createLogger(level = "info"): Logger {
  return pino({
    level,
    redact: {
      paths: redactedPaths,
      censor: "[REDACTED]",
    },
  });
}

export function logSanitizedError(
  logger: Logger,
  message: string,
  error?: unknown,
  context: Record<string, string | number | boolean> = {},
): void {
  const errorType = error instanceof Error ? error.name : "UnknownError";
  logger.error({ ...context, errorType }, message);
}
