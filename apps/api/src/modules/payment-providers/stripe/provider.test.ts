import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { AmbiguousProviderError, DefiniteProviderError } from "../types.js";
import { StripeCheckoutProvider } from "./provider.js";

function request(overrides: Partial<Parameters<StripeCheckoutProvider["createCheckout"]>[0]> = {}) {
  return {
    checkoutSessionId: "11111111-1111-4111-8111-111111111111",
    checkoutToken: "checkout_token_example",
    paymentId: "22222222-2222-4222-8222-222222222222",
    merchantId: "33333333-3333-4333-8333-333333333333",
    title: "Invoice 42",
    amountMinor: 2_500n,
    currency: "USD" as const,
    customerEmail: "customer@example.com",
    expiresAt: new Date(Date.now() + 32 * 60 * 1_000),
    ...overrides,
  };
}

function openSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "cs_test_session_123",
    object: "checkout.session",
    livemode: false,
    url: "https://checkout.stripe.com/c/pay/cs_test_session_123",
    expires_at: Math.floor(Date.now() / 1_000) + 1_900,
    status: "open",
    payment_status: "unpaid",
    currency: "usd",
    amount_total: 2_500,
    payment_intent: null,
    metadata: {
      checkout_session_id: "11111111-1111-4111-8111-111111111111",
      payment_id: "22222222-2222-4222-8222-222222222222",
      merchant_id: "33333333-3333-4333-8333-333333333333",
    },
    ...overrides,
  };
}

describe("StripeCheckoutProvider", () => {
  it("rejects live-mode credentials and out-of-range amounts", async () => {
    expect(
      () =>
        new StripeCheckoutProvider({
          secretKey: "sk_live_example",
          webhookSecret: "whsec_example",
          publicAppUrl: "https://app.example.com",
          timeoutMs: 1_000,
          maxNetworkRetries: 0,
          webhookToleranceSeconds: 300,
        }),
    ).toThrow(/test-mode/);

    const provider = new StripeCheckoutProvider({
      secretKey: "sk_test_example",
      webhookSecret: "whsec_example",
      publicAppUrl: "https://app.example.com",
      timeoutMs: 1_000,
      maxNetworkRetries: 0,
      webhookToleranceSeconds: 300,
      client: {
        checkout: { sessions: { create: vi.fn(), retrieve: vi.fn() } },
        webhooks: { constructEvent: vi.fn() },
      },
    });
    await expect(provider.createCheckout(request({ amountMinor: 49n }), "key")).rejects.toThrow(
      /supported USD range/,
    );
  });

  it("creates a hosted Checkout Session with stable idempotency and validated redirect URLs", async () => {
    const create = vi.fn().mockResolvedValue(openSession());
    const provider = new StripeCheckoutProvider({
      secretKey: "sk_test_example",
      webhookSecret: "whsec_example",
      publicAppUrl: "https://app.example.com",
      timeoutMs: 1_000,
      maxNetworkRetries: 0,
      webhookToleranceSeconds: 300,
      client: {
        checkout: { sessions: { create, retrieve: vi.fn() } },
        webhooks: { constructEvent: vi.fn() },
      },
    });

    const session = await provider.createCheckout(request(), "stripe_checkout_stable_key");
    expect(session.sessionId).toBe("cs_test_session_123");
    expect(session.url).toBe("https://checkout.stripe.com/c/pay/cs_test_session_123");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "payment",
        allowed_payment_method_types: ["card"],
        allow_promotion_codes: false,
        adaptive_pricing: { enabled: false },
        automatic_tax: { enabled: false },
        line_items: [
          expect.objectContaining({
            quantity: 1,
            price_data: expect.objectContaining({
              currency: "usd",
              unit_amount: 2_500,
            }),
          }),
        ],
      }),
      { idempotencyKey: "stripe_checkout_stable_key" },
    );
  });

  it("treats unexpected redirect URLs and connection failures as ambiguous outcomes", async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(openSession({ url: "https://attacker.example/pay" }))
      .mockRejectedValueOnce(new Stripe.errors.StripeConnectionError({ message: "timeout" }));
    const provider = new StripeCheckoutProvider({
      secretKey: "sk_test_example",
      webhookSecret: "whsec_example",
      publicAppUrl: "https://app.example.com",
      timeoutMs: 1_000,
      maxNetworkRetries: 0,
      webhookToleranceSeconds: 300,
      client: {
        checkout: { sessions: { create, retrieve: vi.fn() } },
        webhooks: { constructEvent: vi.fn() },
      },
    });

    await expect(provider.createCheckout(request(), "key-a")).rejects.toBeInstanceOf(
      AmbiguousProviderError,
    );
    await expect(provider.createCheckout(request(), "key-b")).rejects.toBeInstanceOf(
      AmbiguousProviderError,
    );
  });

  it("maps definite Stripe rejections without treating them as ambiguous outcomes", async () => {
    const create = vi
      .fn()
      .mockRejectedValue(new Stripe.errors.StripeInvalidRequestError({ message: "invalid" }));
    const provider = new StripeCheckoutProvider({
      secretKey: "sk_test_example",
      webhookSecret: "whsec_example",
      publicAppUrl: "https://app.example.com",
      timeoutMs: 1_000,
      maxNetworkRetries: 0,
      webhookToleranceSeconds: 300,
      client: {
        checkout: { sessions: { create, retrieve: vi.fn() } },
        webhooks: { constructEvent: vi.fn() },
      },
    });
    await expect(provider.createCheckout(request(), "key-c")).rejects.toBeInstanceOf(
      DefiniteProviderError,
    );
  });
});
