import { pino, type Logger } from "pino";
import { getActiveTraceContext } from "./modules/observability/otel.js";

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
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "SIMULATOR_WEBHOOK_SECRET",
  "OPENAI_COMPATIBLE_API_KEY",
  "apiKey",
  "*.apiKey",
  "req.headers['x-api-key']",
  "prompt",
  "*.prompt",
  "question",
  "*.question",
  "stripeSignature",
  "*.stripeSignature",
  "req.headers['stripe-signature']",
  "req.headers['flowledger-simulator-signature']",
  "checkoutToken",
  "*.checkoutToken",
  "checkoutUrl",
  "*.checkoutUrl",
  "redirectUrl",
  "*.redirectUrl",
];

export function createLogger(level = "info"): Logger {
  return pino({
    level,
    redact: {
      paths: redactedPaths,
      censor: "[REDACTED]",
    },
    mixin() {
      const { traceId, spanId } = getActiveTraceContext();
      return {
        ...(traceId ? { trace_id: traceId } : {}),
        ...(spanId ? { span_id: spanId } : {}),
      };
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
