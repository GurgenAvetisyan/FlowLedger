import Stripe from "stripe";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../../app.js";
import { StripeCheckoutProvider } from "./provider.js";
import { configureStripeWebhookRoute } from "./webhook-route.js";

const webhookSecret = "whsec_test_webhook_secret";

function eventPayload(overrides: { livemode?: boolean; type?: string } = {}) {
  return JSON.stringify({
    id: "evt_test_123",
    object: "event",
    api_version: "2026-11-18.endive",
    created: 1_798_800_000,
    data: { object: { id: "cs_test_checkout_123", object: "checkout.session" } },
    livemode: overrides.livemode ?? false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: overrides.type ?? "checkout.session.completed",
  });
}

function testApp(tolerance = 300) {
  const provider = new StripeCheckoutProvider({
    secretKey: "sk_test_example",
    webhookSecret,
    publicAppUrl: "https://app.example.com",
    timeoutMs: 1_000,
    maxNetworkRetries: 0,
    webhookToleranceSeconds: tolerance,
  });
  const process = vi.fn().mockResolvedValue(undefined);
  const app = createApp({
    readiness: {
      postgres: () => Promise.resolve(),
      redis: () => Promise.resolve(),
    },
    configureRawRoutes: (router) => configureStripeWebhookRoute(router, provider, { process }),
  });
  return { app, process };
}

describe("Stripe webhook route", () => {
  it("verifies the exact raw body before accepting a test-mode event", async () => {
    const { app, process } = testApp();
    const payload = eventPayload();
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: webhookSecret,
    });
    const response = await request(app)
      .post("/api/v1/webhooks/stripe")
      .set("content-type", "application/json")
      .set("stripe-signature", signature)
      .send(payload);
    expect(response.status).toBe(200);
    expect(process).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "evt_test_123",
        type: "checkout.session.completed",
        livemode: false,
      }),
    );
  });

  it.each([
    { name: "missing", signature: undefined },
    { name: "invalid", signature: "t=1,v1=invalid" },
  ])("rejects a $name signature", async ({ signature }) => {
    const { app, process } = testApp();
    const pending = request(app)
      .post("/api/v1/webhooks/stripe")
      .set("content-type", "application/json");
    if (signature) pending.set("stripe-signature", signature);
    const response = await pending.send(eventPayload());
    expect(response.status).toBe(400);
    expect(process).not.toHaveBeenCalled();
  });

  it("rejects expired signatures and signed live-mode events", async () => {
    const { app, process } = testApp(30);
    const payload = eventPayload();
    const expired = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: webhookSecret,
      timestamp: Math.floor(Date.now() / 1_000) - 60,
    });
    expect(
      (
        await request(app)
          .post("/api/v1/webhooks/stripe")
          .set("content-type", "application/json")
          .set("stripe-signature", expired)
          .send(payload)
      ).status,
    ).toBe(400);

    const livePayload = eventPayload({ livemode: true });
    const liveSignature = Stripe.webhooks.generateTestHeaderString({
      payload: livePayload,
      secret: webhookSecret,
    });
    expect(
      (
        await request(app)
          .post("/api/v1/webhooks/stripe")
          .set("content-type", "application/json")
          .set("stripe-signature", liveSignature)
          .send(livePayload)
      ).status,
    ).toBe(400);
    expect(process).not.toHaveBeenCalled();
  });
});
