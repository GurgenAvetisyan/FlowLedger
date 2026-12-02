import {
  createInvestigationRequestSchema,
  investigationDetailSchema,
  investigationListQuerySchema,
  investigationListResponseSchema,
  operationsStatusResponseSchema,
} from "@flowledger/shared";
import type { csrfSync } from "csrf-sync";
import type { RequestHandler, Router } from "express";
import { z } from "zod";
import { HttpError } from "../../middleware/errors.js";
import { asyncRoute, requireAuthentication } from "../auth/routes.js";
import type { OperationsRateLimiter } from "./rate-limit.js";
import type { OperationsService } from "./service.js";
import type { OperationsRepository } from "./types.js";

type CsrfUtilities = ReturnType<typeof csrfSync>;

const idParamSchema = z.object({ id: z.string().uuid() }).strict();

export interface OperationsRouteOptions {
  service: OperationsService;
  repository: Pick<OperationsRepository, "isActiveOperator">;
  rateLimiter: Pick<OperationsRateLimiter, "consume">;
  csrf: CsrfUtilities;
  allowedOrigins: ReadonlySet<string>;
}

function requireJsonAndTrustedOrigin(allowedOrigins: ReadonlySet<string>): RequestHandler {
  return (request, _response, next) => {
    const origin = request.get("origin");
    if (!origin || !allowedOrigins.has(origin)) {
      return next(new HttpError(403, "Origin not allowed"));
    }
    if (!request.is("application/json")) {
      return next(new HttpError(415, "JSON required"));
    }
    next();
  };
}

function operatorGate(repository: Pick<OperationsRepository, "isActiveOperator">): RequestHandler {
  return (request, _response, next) => {
    const userId = request.session.userId;
    if (!userId) {
      next(new HttpError(401, "Authentication required"));
      return;
    }
    void repository
      .isActiveOperator(userId)
      .then((authorized) => {
        if (!authorized) {
          next(new HttpError(403, "Platform operator authorization required"));
          return;
        }
        next();
      })
      .catch(next);
  };
}

export function configureOperationsRoutes(router: Router, options: OperationsRouteOptions): void {
  const operatorAuth: RequestHandler[] = [requireAuthentication, operatorGate(options.repository)];

  const stateProtection: RequestHandler[] = [
    requireJsonAndTrustedOrigin(options.allowedOrigins),
    options.csrf.csrfSynchronisedProtection,
  ];

  router.get(
    "/api/v1/operations/status",
    ...operatorAuth,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      await options.rateLimiter.consume(userId, "read");
      const status = await options.service.getStatus();
      response
        .set("Cache-Control", "private, no-store")
        .json(operationsStatusResponseSchema.parse(status));
    }),
  );

  router.post(
    "/api/v1/operations/investigations",
    ...operatorAuth,
    ...stateProtection,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      await options.rateLimiter.consume(userId, "create");
      const body = createInvestigationRequestSchema.parse(request.body);
      const detail = await options.service.createInvestigation(userId, body.question);
      response
        .status(202)
        .set("Cache-Control", "private, no-store")
        .json(investigationDetailSchema.parse(detail));
    }),
  );

  router.get(
    "/api/v1/operations/investigations",
    ...operatorAuth,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      await options.rateLimiter.consume(userId, "read");
      const query = investigationListQuerySchema.parse(request.query);
      const list = await options.service.listInvestigations(query);
      response
        .set("Cache-Control", "private, no-store")
        .json(investigationListResponseSchema.parse(list));
    }),
  );

  router.get(
    "/api/v1/operations/investigations/:id",
    ...operatorAuth,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      await options.rateLimiter.consume(userId, "read");
      const { id } = idParamSchema.parse(request.params);
      const detail = await options.service.getInvestigation(id);
      response
        .set("Cache-Control", "private, no-store")
        .json(investigationDetailSchema.parse(detail));
    }),
  );

  router.post(
    "/api/v1/operations/investigations/:id/cancel",
    ...operatorAuth,
    ...stateProtection,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      await options.rateLimiter.consume(userId, "create");
      const { id } = idParamSchema.parse(request.params);
      const detail = await options.service.cancelInvestigation(id, userId);
      response
        .set("Cache-Control", "private, no-store")
        .json(investigationDetailSchema.parse(detail));
    }),
  );
}
