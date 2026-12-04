import {
  checkoutInitiationResponseSchema,
  checkoutInitiationSchema,
  checkoutPublicStatusSchema,
  createPaymentLinkSchema,
  idempotencyKeySchema,
  paymentLinkDetailsSchema,
  paymentLinkListQuerySchema,
  paymentLinkListResponseSchema,
  paymentLinkSummarySchema,
  publicPaymentLinkSchema,
  publicTokenSchema,
} from "@flowledger/shared";
import type { csrfSync } from "csrf-sync";
import type { Request, RequestHandler, Router } from "express";
import { z } from "zod";
import { HttpError } from "../../middleware/errors.js";
import { asyncRoute, requireAuthentication } from "../auth/routes.js";
import type { ProviderReconciliationService } from "../payment-providers/reconciliation-service.js";
import { DefiniteProviderError } from "../payment-providers/types.js";
import { checkoutRequestFingerprint } from "./repository.js";
import type { CheckoutRateLimiter } from "./rate-limit.js";
import type { PaymentLinkRepository, PaymentLinkResult } from "./types.js";

type CsrfUtilities = ReturnType<typeof csrfSync>;

export interface PaymentLinkRouteOptions {
  repository: PaymentLinkRepository;
  rateLimiter: Pick<CheckoutRateLimiter, "consume">;
  csrf: CsrfUtilities;
  allowedOrigins: ReadonlySet<string>;
  reconciliation?: Pick<ProviderReconciliationService, "reconcileDetailed">;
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
  const value = request.session.userId;
  if (!value) throw new HttpError(401, "Authentication required");
  return value;
}

function clientIp(request: Request): string {
  return request.ip || request.socket.remoteAddress || "unknown";
}

function requireValue<T>(result: PaymentLinkResult<T>): T {
  if (result.access === "not_found") throw new HttpError(404, "Merchant not found");
  if (result.access === "suspended") throw new HttpError(403, "Merchant unavailable");
  if (result.access === "forbidden") throw new HttpError(403, "Insufficient permission");
  return result.value;
}

function validExpiration(expiresAt: string | null | undefined, now: Date): void {
  if (!expiresAt) return;
  const expiration = new Date(expiresAt);
  if (expiration <= now || expiration.getTime() > now.getTime() + 365 * 24 * 60 * 60 * 1_000) {
    throw new HttpError(400, "Expiration must be within the next 365 days");
  }
}

export function configurePaymentLinkRoutes(
  router: Router,
  options: PaymentLinkRouteOptions,
  now: () => Date = () => new Date(),
): void {
  const authenticatedMutation = [
    requireJsonAndTrustedOrigin(options.allowedOrigins),
    options.csrf.csrfSynchronisedProtection,
    requireAuthentication,
  ];
  const publicMutation = [requireJsonAndTrustedOrigin(options.allowedOrigins)];

  router.get(
    "/api/v1/merchants/:merchantId/payment-links",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const query = paymentLinkListQuerySchema.parse(request.query);
      const value = requireValue(
        await options.repository.list(userId(request), merchantId, query, now()),
      );
      response
        .set("Cache-Control", "private, no-store")
        .json(paymentLinkListResponseSchema.parse(value));
    }),
  );

  router.post(
    "/api/v1/merchants/:merchantId/payment-links",
    ...authenticatedMutation,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const input = createPaymentLinkSchema.parse(request.body);
      const currentTime = now();
      validExpiration(input.expiresAt, currentTime);
      const value = requireValue(
        await options.repository.create(userId(request), merchantId, input, currentTime),
      );
      response
        .status(201)
        .set("Cache-Control", "private, no-store")
        .json(paymentLinkSummarySchema.parse(value));
    }),
  );

  router.get(
    "/api/v1/merchants/:merchantId/payment-links/:linkId",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const linkId = idSchema.parse(request.params.linkId);
      const value = requireValue(
        await options.repository.detail(userId(request), merchantId, linkId, now()),
      );
      if (!value) throw new HttpError(404, "Payment link not found");
      response
        .set("Cache-Control", "private, no-store")
        .json(paymentLinkDetailsSchema.parse(value));
    }),
  );

  router.post(
    "/api/v1/merchants/:merchantId/payment-links/:linkId/deactivate",
    ...authenticatedMutation,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const linkId = idSchema.parse(request.params.linkId);
      const value = requireValue(
        await options.repository.deactivate(userId(request), merchantId, linkId, now()),
      );
      if (!value) throw new HttpError(404, "Payment link not found");
      response
        .set("Cache-Control", "private, no-store")
        .json(paymentLinkSummarySchema.parse(value));
    }),
  );

  router.get(
    "/api/v1/public/payment-links/:token",
    asyncRoute(async (request, response) => {
      const token = publicTokenSchema.parse(request.params.token);
      await options.rateLimiter.consume("link", clientIp(request), token);
      const value = await options.repository.publicLink(token, now());
      if (!value) throw new HttpError(404, "Payment link not found");
      response
        .set(
          "Cache-Control",
          value.status === "active" ? "public, max-age=60" : "private, no-store",
        )
        .json(publicPaymentLinkSchema.parse(value));
    }),
  );

  router.post(
    "/api/v1/public/payment-links/:token/checkout",
    ...publicMutation,
    asyncRoute(async (request, response) => {
      const token = publicTokenSchema.parse(request.params.token);
      const input = checkoutInitiationSchema.parse(request.body);
      const idempotencyKey = idempotencyKeySchema.parse(request.get("idempotency-key"));
      await options.rateLimiter.consume("link", clientIp(request), token);
      const customerEmail = input.customerEmail ?? null;
      const result = await options.repository.initiateCheckout(
        token,
        {
          idempotencyKey,
          requestFingerprint: checkoutRequestFingerprint(customerEmail),
          customerEmail,
        },
        now(),
      );
      if (result.outcome === "not_found") throw new HttpError(404, "Payment link not found");
      if (result.outcome === "unavailable") throw new HttpError(410, "Payment link unavailable");
      if (result.outcome === "conflict") {
        throw new HttpError(409, "Idempotency key already used with different request data");
      }
      const responseStatus =
        result.outcome === "created"
          ? result.value.providerStatus === "created" ||
            result.value.providerStatus === "not_applicable" ||
            result.value.providerStatus === undefined
            ? 201
            : 202
          : 200;
      response
        .status(responseStatus)
        .set("Cache-Control", "private, no-store")
        .json(checkoutInitiationResponseSchema.parse(result.value));
    }),
  );

  // Strictly observational read endpoint: returns current persisted checkout state.
  router.get(
    "/api/v1/public/checkout/:token/status",
    asyncRoute(async (request, response) => {
      const token = publicTokenSchema.parse(request.params.token);
      await options.rateLimiter.consume("checkout", clientIp(request), token);
      const value = await options.repository.publicStatus(token, now());
      if (!value) throw new HttpError(404, "Checkout not found");
      response
        .set("Cache-Control", "private, no-store")
        .json(checkoutPublicStatusSchema.parse(value));
    }),
  );

  // Explicit state-reconciling endpoint for provider-backed checkouts.
  router.post(
    "/api/v1/public/checkout/:token/refresh",
    asyncRoute(async (request, response) => {
      const origin = request.get("origin");
      if (origin && !options.allowedOrigins.has(origin)) {
        throw new HttpError(403, "Origin not allowed");
      }
      const token = publicTokenSchema.parse(request.params.token);
      await options.rateLimiter.consume("checkout", clientIp(request), token);
      const currentTime = now();
      if (options.reconciliation && options.repository.findCheckoutSessionIdByToken) {
        const checkoutSessionId = await options.repository.findCheckoutSessionIdByToken(token);
        if (!checkoutSessionId) throw new HttpError(404, "Checkout not found");
        try {
          await options.reconciliation.reconcileDetailed(checkoutSessionId, currentTime);
        } catch (error) {
          // Sandbox checkouts have no provider operation row; return observational status cleanly.
          if (!(error instanceof DefiniteProviderError && error.code === "session_not_found")) {
            throw error;
          }
        }
      }
      const value = await options.repository.publicStatus(token, currentTime);
      if (!value) throw new HttpError(404, "Checkout not found");
      response
        .set("Cache-Control", "private, no-store")
        .json(checkoutPublicStatusSchema.parse(value));
    }),
  );
}
