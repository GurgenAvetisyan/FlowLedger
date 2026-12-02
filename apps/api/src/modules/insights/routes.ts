import {
  insightsAskRequestSchema,
  insightsAskResponseSchema,
  insightsOverviewResponseSchema,
  insightsPeriodQuerySchema,
  insightsRefreshRequestSchema,
  insightsRefreshResponseSchema,
  insightsStatusResponseSchema,
} from "@flowledger/shared";
import type { csrfSync } from "csrf-sync";
import type { Request, RequestHandler, Router } from "express";
import { z } from "zod";
import { HttpError } from "../../middleware/errors.js";
import { asyncRoute, requireAuthentication } from "../auth/routes.js";
import type { InsightsRateLimiter } from "./rate-limit.js";
import type { InsightsAccessResult } from "./repository.js";
import type { InsightsService } from "./service.js";
import type { InsightsTelemetry } from "./telemetry.js";

type CsrfUtilities = ReturnType<typeof csrfSync>;

export interface InsightsRouteOptions {
  service: InsightsService;
  rateLimiter: Pick<InsightsRateLimiter, "consume">;
  telemetry: Pick<InsightsTelemetry, "recordRateLimitRejection">;
  csrf: CsrfUtilities;
  allowedOrigins: ReadonlySet<string>;
}

const idSchema = z.string().uuid();

function requireJsonAndTrustedOrigin(allowedOrigins: ReadonlySet<string>): RequestHandler {
  return (request, _response, next) => {
    const origin = request.get("origin");
    if (!origin || !allowedOrigins.has(origin)) {
      next(new HttpError(403, "Origin not allowed"));
      return;
    }
    if (!request.is("application/json")) {
      next(new HttpError(415, "JSON required"));
      return;
    }
    next();
  };
}

function userId(request: Request): string {
  const id = request.session.userId;
  if (!id) throw new HttpError(401, "Authentication required");
  return id;
}

function requireValue<T>(result: InsightsAccessResult<T>): T {
  if (result.access === "not_found") throw new HttpError(404, "Merchant not found");
  if (result.access === "suspended") throw new HttpError(403, "Merchant unavailable");
  if (result.access === "forbidden") throw new HttpError(403, "Insufficient permission");
  return result.value;
}

async function consumeRateLimit(
  rateLimiter: Pick<InsightsRateLimiter, "consume">,
  telemetry: Pick<InsightsTelemetry, "recordRateLimitRejection">,
  scope: "overview" | "ask" | "refresh",
  uid: string,
  merchantId: string,
): Promise<void> {
  try {
    await rateLimiter.consume(scope, uid, merchantId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) {
      telemetry.recordRateLimitRejection();
    }
    throw error;
  }
}

export function configureInsightsRoutes(router: Router, options: InsightsRouteOptions): void {
  const authenticatedMutation = [
    requireJsonAndTrustedOrigin(options.allowedOrigins),
    options.csrf.csrfSynchronisedProtection,
    requireAuthentication,
  ];

  router.get(
    "/api/v1/merchants/:merchantId/insights",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const query = insightsPeriodQuerySchema.parse(request.query);
      const uid = userId(request);
      await consumeRateLimit(options.rateLimiter, options.telemetry, "overview", uid, merchantId);

      const controller = new AbortController();
      response.on("close", () => {
        if (!response.writableFinished) controller.abort();
      });

      const result = requireValue(
        await options.service.getOverview(uid, merchantId, query, controller.signal),
      );
      response
        .set("Cache-Control", "private, no-store")
        .json(insightsOverviewResponseSchema.parse(result));
    }),
  );

  router.get(
    "/api/v1/merchants/:merchantId/insights/status",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const uid = userId(request);
      const result = requireValue(await options.service.getStatus(uid, merchantId));
      response
        .set("Cache-Control", "private, no-store")
        .json(insightsStatusResponseSchema.parse(result));
    }),
  );

  router.post(
    "/api/v1/merchants/:merchantId/insights/refresh",
    ...authenticatedMutation,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const body = insightsRefreshRequestSchema.parse(request.body ?? {});
      const uid = userId(request);
      await consumeRateLimit(options.rateLimiter, options.telemetry, "refresh", uid, merchantId);

      const result = requireValue(await options.service.requestRefresh(uid, merchantId, body));
      response
        .status(result.queued ? 202 : 200)
        .set("Cache-Control", "private, no-store")
        .json(insightsRefreshResponseSchema.parse(result));
    }),
  );

  router.post(
    "/api/v1/merchants/:merchantId/insights/ask",
    ...authenticatedMutation,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const body = insightsAskRequestSchema.parse(request.body);
      const uid = userId(request);
      await consumeRateLimit(options.rateLimiter, options.telemetry, "ask", uid, merchantId);

      const controller = new AbortController();
      response.on("close", () => {
        if (!response.writableFinished) controller.abort();
      });

      const result = requireValue(
        await options.service.askQuestion(uid, merchantId, body, controller.signal),
      );
      response
        .set("Cache-Control", "private, no-store")
        .json(insightsAskResponseSchema.parse(result));
    }),
  );
}
