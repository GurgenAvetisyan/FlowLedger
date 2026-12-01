import express, { type Express } from "express";
import { HttpError } from "../../../middleware/errors.js";
import { asyncRoute } from "../../auth/routes.js";
import type { CheckoutProvider } from "../types.js";
import type { ProviderWebhookService } from "../webhook-service.js";

export function configureStripeWebhookRoute(
  app: Express,
  provider: CheckoutProvider,
  webhookService: Pick<ProviderWebhookService, "process">,
): void {
  app.post(
    "/api/v1/webhooks/stripe",
    express.raw({ type: "application/json", limit: "256kb" }),
    asyncRoute(async (request, response) => {
      const signature = request.get("stripe-signature");
      if (!signature) throw new HttpError(400, "Invalid webhook signature");
      if (!Buffer.isBuffer(request.body)) throw new HttpError(415, "Raw JSON body required");
      let event;
      try {
        event = provider.verifyWebhook(request.body, signature);
      } catch {
        throw new HttpError(400, "Invalid webhook signature");
      }
      await webhookService.process(event);
      response.status(200).json({ received: true });
    }),
  );
}
