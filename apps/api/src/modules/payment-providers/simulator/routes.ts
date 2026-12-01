import express, { type Express, type RequestHandler } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../db/client.js";
import { checkoutSessions } from "../../../db/schema.js";
import { HttpError } from "../../../middleware/errors.js";
import { asyncRoute } from "../../auth/routes.js";
import type { CheckoutRateLimiter } from "../../payment-links/rate-limit.js";
import type { ProviderWebhookService } from "../webhook-service.js";
import {
  isSimulatorScenario,
  type LocalPaymentSimulator,
  type SimulatorScenario,
} from "./provider.js";

const scenarioBodySchema = z
  .object({
    scenario: z.string().min(1).max(64),
  })
  .strict();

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

function clientIp(request: express.Request): string {
  return request.ip || request.socket.remoteAddress || "unknown";
}

export interface SimulatorRouteOptions {
  simulator: LocalPaymentSimulator;
  webhookService: Pick<ProviderWebhookService, "process">;
  database: Database["db"];
  rateLimiter: Pick<CheckoutRateLimiter, "consume">;
  allowedOrigins: ReadonlySet<string>;
}

export function configureSimulatorRoutes(app: Express, options: SimulatorRouteOptions): void {
  const { simulator, webhookService, database, rateLimiter, allowedOrigins } = options;

  app.get(
    "/api/v1/simulator/sessions/:providerSessionId",
    asyncRoute(async (request, response) => {
      const providerSessionId = request.params.providerSessionId;
      if (!providerSessionId?.startsWith("cs_sim_")) {
        throw new HttpError(404, "Simulator checkout session was not found");
      }
      await rateLimiter.consume("simulator", clientIp(request), providerSessionId);
      const publicSession = await simulator.getPublicSession(providerSessionId);
      if (!publicSession || !publicSession.session.checkoutSessionId) {
        throw new HttpError(404, "Simulator checkout session was not found");
      }
      const [checkout] = await database
        .select({
          publicToken: checkoutSessions.publicToken,
          paymentId: checkoutSessions.paymentId,
        })
        .from(checkoutSessions)
        .where(eq(checkoutSessions.id, publicSession.session.checkoutSessionId))
        .limit(1);
      if (!checkout) {
        throw new HttpError(404, "Simulator checkout session was not found");
      }
      response.status(200).json({
        providerSessionId: publicSession.session.sessionId,
        checkoutToken: checkout.publicToken,
        checkoutState: publicSession.session.state,
        paymentState: publicSession.session.paymentState,
        amountMinor: publicSession.session.amountMinor.toString(),
        currency: publicSession.session.currency,
        expiresAt: publicSession.session.expiresAt.toISOString(),
        feeStatus: publicSession.session.fee.status,
        feeMinor:
          publicSession.session.fee.status === "known"
            ? publicSession.session.fee.amountMinor.toString()
            : "0",
        simulated: true,
        scenarios: [
          "succeed",
          "fail",
          "pending",
          "expire",
          "duplicate_last_event",
          "out_of_order_expire_then_pay",
          "provider_failure",
        ] satisfies SimulatorScenario[],
      });
    }),
  );

  app.post(
    "/api/v1/simulator/sessions/:providerSessionId/scenarios",
    express.json({ limit: "16kb" }),
    requireJsonAndTrustedOrigin(allowedOrigins),
    asyncRoute(async (request, response) => {
      const providerSessionId = request.params.providerSessionId;
      if (!providerSessionId?.startsWith("cs_sim_")) {
        throw new HttpError(404, "Simulator checkout session was not found");
      }
      await rateLimiter.consume("simulator", clientIp(request), providerSessionId);
      const parsed = scenarioBodySchema.safeParse(request.body);
      if (!parsed.success || !isSimulatorScenario(parsed.data.scenario)) {
        throw new HttpError(400, "Unsupported simulator scenario");
      }
      let result;
      try {
        result = await simulator.applyScenario(providerSessionId, parsed.data.scenario);
      } catch {
        throw new HttpError(409, "Simulator scenario could not be applied");
      }
      for (const event of result.events) {
        await webhookService.process(event);
      }
      const session = await simulator.retrieveCheckout(providerSessionId);
      response.status(200).json({
        applied: parsed.data.scenario,
        eventCount: result.events.length,
        checkoutState: session.state,
        paymentState: session.paymentState,
        feeStatus: session.fee.status,
        feeMinor: session.fee.status === "known" ? session.fee.amountMinor.toString() : "0",
        simulated: true,
      });
    }),
  );

  app.post(
    "/api/v1/webhooks/simulator",
    express.raw({ type: "application/json", limit: "256kb" }),
    asyncRoute(async (request, response) => {
      const signature = request.get("flowledger-simulator-signature");
      if (!signature) throw new HttpError(400, "Invalid webhook signature");
      if (!Buffer.isBuffer(request.body)) throw new HttpError(415, "Raw JSON body required");
      let event;
      try {
        event = simulator.verifyWebhook(request.body, signature);
      } catch {
        throw new HttpError(400, "Invalid webhook signature");
      }
      await webhookService.process(event);
      response.status(200).json({ received: true });
    }),
  );
}
