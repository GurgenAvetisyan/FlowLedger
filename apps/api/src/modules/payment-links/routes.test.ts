import { csrfSync } from "csrf-sync";
import session from "express-session";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { createLogger } from "../../logger.js";
import { checkoutRequestFingerprint } from "./repository.js";
import { configurePaymentLinkRoutes } from "./routes.js";
import type { PaymentLinkRepository } from "./types.js";

const userId = "00000000-0000-4000-8000-000000000001";
const merchantId = "00000000-0000-4000-8000-000000000002";
const linkId = "00000000-0000-4000-8000-000000000003";
const publicToken = "A".repeat(32);
const checkoutToken = "B".repeat(32);
const now = new Date("2026-03-01T12:00:00.000Z");
const link = {
  id: linkId,
  merchantId,
  reference: "plink_1234567890abcdef12345678",
  publicToken,
  title: "Architecture workshop",
  description: "A fictional sandbox order",
  amountMinor: "12500",
  currency: "USD" as const,
  status: "active" as const,
  expiresAt: null,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
  deactivatedAt: null,
};

function repository(overrides: Partial<PaymentLinkRepository> = {}): PaymentLinkRepository {
  return {
    list: vi.fn().mockResolvedValue({
      access: "authorized",
      value: { items: [link], total: 1, page: 1, pageSize: 20, totalPages: 1 },
    }),
    create: vi.fn().mockResolvedValue({ access: "authorized", value: link }),
    detail: vi.fn().mockResolvedValue({
      access: "authorized",
      value: { ...link, associatedPayments: [] },
    }),
    deactivate: vi.fn().mockResolvedValue({
      access: "authorized",
      value: { ...link, status: "deactivated", deactivatedAt: now.toISOString() },
    }),
    publicLink: vi.fn().mockResolvedValue({
      merchantName: "FlowLedger Demo",
      title: link.title,
      description: link.description,
      amountMinor: link.amountMinor,
      currency: "USD",
      status: "active",
      expiresAt: null,
    }),
    initiateCheckout: vi.fn().mockResolvedValue({
      outcome: "created",
      value: {
        checkoutToken,
        status: "pending",
        expiresAt: "2026-03-01T12:30:00.000Z",
      },
    }),
    publicStatus: vi.fn().mockResolvedValue({
      status: "pending",
      amountMinor: link.amountMinor,
      currency: "USD",
      paymentTitle: link.title,
      merchantName: "FlowLedger Demo",
      expiresAt: "2026-03-01T12:30:00.000Z",
    }),
    ...overrides,
  };
}

function build(paymentLinks: PaymentLinkRepository, authenticated = true) {
  const csrf = csrfSync();
  const consume = vi.fn().mockResolvedValue(undefined);
  const app = createApp({
    readiness: { postgres: vi.fn(), redis: vi.fn() },
    logger: createLogger("silent"),
    corsOrigins: ["https://app.example.com"],
    configureRoutes: (router) => {
      router.use(
        session({
          secret: "test-session-secret-with-at-least-32-characters",
          resave: false,
          saveUninitialized: false,
        }),
      );
      if (authenticated) {
        router.use((requestValue, _response, next) => {
          requestValue.session.userId = userId;
          next();
        });
      }
      router.get("/test/csrf", (requestValue, response) => {
        response.json({ csrfToken: csrf.generateToken(requestValue) });
      });
      configurePaymentLinkRoutes(
        router,
        {
          repository: paymentLinks,
          rateLimiter: { consume },
          csrf,
          allowedOrigins: new Set(["https://app.example.com"]),
        },
        () => now,
      );
    },
  });
  return { app, consume };
}

describe("payment-link routes", () => {
  it("uses the current session identity for tenant-scoped reads", async () => {
    const paymentLinks = repository();
    const response = await request(build(paymentLinks).app).get(
      `/api/v1/merchants/${merchantId}/payment-links`,
    );

    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(1);
    expect(paymentLinks.list).toHaveBeenCalledWith(
      userId,
      merchantId,
      expect.objectContaining({ page: 1, pageSize: 20 }),
      now,
    );
  });

  it("preserves CSRF and trusted-origin protection for merchant mutations", async () => {
    const paymentLinks = repository();
    const agent = request.agent(build(paymentLinks).app);
    const tokenResponse = await agent.get("/test/csrf").set("Origin", "https://app.example.com");
    const response = await agent
      .post(`/api/v1/merchants/${merchantId}/payment-links`)
      .set("Origin", "https://app.example.com")
      .set("X-CSRF-Token", tokenResponse.body.csrfToken)
      .send({ title: "Architecture workshop", amountMinor: "12500", currency: "USD" });

    expect(response.status).toBe(201);
    expect(paymentLinks.create).toHaveBeenCalledWith(
      userId,
      merchantId,
      expect.objectContaining({ amountMinor: "12500", currency: "USD" }),
      now,
    );
    expect(
      (
        await request(build(paymentLinks).app)
          .post(`/api/v1/merchants/${merchantId}/payment-links`)
          .set("Origin", "https://app.example.com")
          .send({ title: "Workshop", amountMinor: "12500", currency: "USD" })
      ).status,
    ).toBe(403);
  });

  it("returns a narrow public link representation and applies rate limits", async () => {
    const { app, consume } = build(repository(), false);
    const response = await request(app).get(`/api/v1/public/payment-links/${publicToken}`);

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toContain("max-age=60");
    expect(response.body).not.toHaveProperty("merchantId");
    expect(response.body).not.toHaveProperty("publicToken");
    expect(consume).toHaveBeenCalledWith("link", expect.any(String), publicToken);
  });

  it("creates checkout with normalized input and a server-derived fingerprint", async () => {
    const paymentLinks = repository();
    const response = await request(build(paymentLinks, false).app)
      .post(`/api/v1/public/payment-links/${publicToken}/checkout`)
      .set("Origin", "https://app.example.com")
      .set("Idempotency-Key", "checkout-attempt-0001")
      .send({ customerEmail: " BUYER@Example.com " });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      checkoutToken,
      status: "pending",
      expiresAt: "2026-03-01T12:30:00.000Z",
      mode: "local_simulator",
      providerStatus: "not_applicable",
      redirectUrl: null,
    });
    expect(paymentLinks.initiateCheckout).toHaveBeenCalledWith(
      publicToken,
      {
        idempotencyKey: "checkout-attempt-0001",
        requestFingerprint: checkoutRequestFingerprint("buyer@example.com"),
        customerEmail: "buyer@example.com",
      },
      now,
    );
  });

  it("rejects checkout attempts that try to override trusted financial fields", async () => {
    const paymentLinks = repository();
    const response = await request(build(paymentLinks, false).app)
      .post(`/api/v1/public/payment-links/${publicToken}/checkout`)
      .set("Origin", "https://app.example.com")
      .set("Idempotency-Key", "checkout-attempt-0001")
      .send({ amountMinor: "1", currency: "EUR", merchantId });

    expect(response.status).toBe(400);
    expect(paymentLinks.initiateCheckout).not.toHaveBeenCalled();
  });

  it("rejects untrusted checkout mutations and maps idempotency conflicts", async () => {
    const conflicting = repository({
      initiateCheckout: vi.fn().mockResolvedValue({ outcome: "conflict" }),
    });
    const app = build(conflicting, false).app;
    expect(
      (
        await request(app)
          .post(`/api/v1/public/payment-links/${publicToken}/checkout`)
          .set("Idempotency-Key", "checkout-attempt-0001")
          .send({})
      ).status,
    ).toBe(403);
    const response = await request(app)
      .post(`/api/v1/public/payment-links/${publicToken}/checkout`)
      .set("Origin", "https://app.example.com")
      .set("Idempotency-Key", "checkout-attempt-0001")
      .send({});
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: "Idempotency key already used with different request data",
    });
  });

  it("uses an independent opaque token for minimal checkout status", async () => {
    const { app, consume } = build(repository(), false);
    const response = await request(app).get(`/api/v1/public/checkout/${checkoutToken}/status`);

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.body).not.toHaveProperty("customerEmail");
    expect(response.body).not.toHaveProperty("paymentId");
    expect(consume).toHaveBeenCalledWith("checkout", expect.any(String), checkoutToken);
  });
});
