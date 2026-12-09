import {
  errorResponseSchema,
  healthResponseSchema,
  readinessResponseSchema,
} from "@flowledger/shared";
import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";
import { createLogger } from "./logger.js";
import { HttpError, errorHandler } from "./middleware/errors.js";
import { createHttpMetricsMiddleware, setDependencyUp } from "./modules/observability/index.js";

export interface ReadinessDependencies {
  postgres: () => Promise<void>;
  redis: () => Promise<void>;
}

export interface CreateAppOptions {
  readiness: ReadinessDependencies;
  version?: string;
  logger?: Logger;
  logLevel?: string;
  corsOrigins?: readonly string[];
  trustProxy?: boolean | number;
  readinessTimeoutMs?: number;
  configureRawRoutes?: (app: Express) => void;
  configureRoutes?: (app: Express) => void;
}

function sanitizedRequestUrl(url: string | undefined): string | undefined {
  return url
    ?.replace(/(\/api\/v1\/public\/payment-links\/)[^/?]+/u, "$1[REDACTED]")
    .replace(/(\/api\/v1\/public\/checkout\/)[^/?]+/u, "$1[REDACTED]")
    .replace(/(\/api\/v1\/simulator\/sessions\/)[^/?]+/u, "$1[REDACTED]");
}

async function checkDependency(
  check: () => Promise<void>,
  timeoutMs: number,
): Promise<"up" | "down"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Dependency check timed out")), timeoutMs);
      }),
    ]);
    return "up";
  } catch {
    return "down";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createApp({
  readiness,
  version = "0.1.0",
  logger = createLogger("info"),
  logLevel,
  corsOrigins = [],
  trustProxy = false,
  readinessTimeoutMs = 1_000,
  configureRawRoutes,
  configureRoutes,
}: CreateAppOptions) {
  const app = express();
  app.set("trust proxy", trustProxy);
  if (logLevel) logger.level = logLevel;
  const allowedOrigins = new Set(corsOrigins);

  app.disable("x-powered-by");
  app.use(createHttpMetricsMiddleware());
  app.use(
    pinoHttp({
      logger,
      serializers: {
        req: (request) => ({
          method: request.method,
          url: sanitizedRequestUrl(request.url),
        }),
      },
    }),
  );
  app.use(helmet());
  configureRawRoutes?.(app);
  app.use(
    cors({
      credentials: true,
      origin: (origin, callback) => {
        if (origin === undefined || allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        callback(new HttpError(403, "Origin not allowed"));
      },
    }),
  );
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/v1/health", (_request, response) => {
    response.json(healthResponseSchema.parse({ status: "ok", version }));
  });

  app.get("/api/v1/ready", async (_request, response, next) => {
    try {
      const [postgres, redis] = await Promise.all([
        checkDependency(readiness.postgres, readinessTimeoutMs),
        checkDependency(readiness.redis, readinessTimeoutMs),
      ]);
      setDependencyUp("postgres", postgres === "up");
      setDependencyUp("redis", redis === "up");
      const ready = postgres === "up" && redis === "up";
      const payload = readinessResponseSchema.parse({
        status: ready ? "ready" : "not_ready",
        checks: { postgres, redis },
      });
      response.status(ready ? 200 : 503).json(payload);
    } catch (error) {
      next(error);
    }
  });

  configureRoutes?.(app);

  app.use((_request, response) => {
    response.status(404).json(errorResponseSchema.parse({ error: "Not found" }));
  });
  app.use(errorHandler);

  return app;
}
