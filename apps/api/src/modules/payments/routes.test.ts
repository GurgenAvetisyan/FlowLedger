import session from "express-session";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { createLogger } from "../../logger.js";
import type { PaymentRepository } from "./types.js";
import { configurePaymentRoutes } from "./routes.js";

const userId = "00000000-0000-4000-8000-000000000001";
const merchantId = "00000000-0000-4000-8000-000000000002";
const paymentId = "00000000-0000-4000-8000-000000000003";
const createdAt = "2026-01-02T12:00:00.000Z";
const payment = {
  id: paymentId,
  merchantId,
  reference: "pay_test_00000001",
  amountMinor: "10000",
  feeMinor: "300",
  netAmountMinor: "9700",
  currency: "USD",
  status: "succeeded" as const,
  paymentMethod: "card" as const,
  provider: "sandbox",
  customerName: "Example Customer",
  customerEmail: "customer@example.com",
  createdAt,
  updatedAt: createdAt,
  succeededAt: createdAt,
};
const event = {
  id: "00000000-0000-4000-8000-000000000004",
  paymentId,
  previousStatus: null,
  newStatus: "succeeded" as const,
  eventType: "created" as const,
  createdAt,
};

function repository(overrides: Partial<PaymentRepository> = {}): PaymentRepository {
  return {
    dashboard: vi.fn().mockResolvedValue({
      access: "authorized",
      value: {
        merchantId,
        currency: "USD",
        interval: {
          start: "2026-01-01T00:00:00.000Z",
          end: "2026-01-08T00:00:00.000Z",
        },
        grossRevenueMinor: "10000",
        netRevenueMinor: "9700",
        totalFeesMinor: "300",
        totalPayments: 1,
        successfulPayments: 1,
        failedPayments: 0,
        pendingPayments: 0,
        successRate: 100,
        previousPeriod: {
          grossRevenueMinor: "0",
          netRevenueMinor: "0",
          totalPayments: 0,
          grossRevenueChangePercent: null,
          totalPaymentsChangePercent: null,
        },
        revenueByDay: [],
        paymentMethodDistribution: [],
        recentPayments: [payment],
      },
    }),
    list: vi.fn().mockResolvedValue({
      access: "authorized",
      value: { items: [payment], total: 1, page: 1, pageSize: 25, totalPages: 1 },
    }),
    detail: vi.fn().mockResolvedValue({
      access: "authorized",
      value: { ...payment, events: [event] },
    }),
    events: vi.fn().mockResolvedValue({ access: "authorized", value: [event] }),
    transition: vi.fn(),
    ...overrides,
  };
}

function build(paymentRepository: PaymentRepository, authenticated = true) {
  return createApp({
    readiness: { postgres: vi.fn(), redis: vi.fn() },
    logger: createLogger("silent"),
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
      configurePaymentRoutes(router, paymentRepository, () => new Date("2026-01-07T12:00:00Z"));
    },
  });
}

describe("payment read APIs", () => {
  it("uses the current user and a validated UTC dashboard interval", async () => {
    const paymentRepository = repository();
    const response = await request(build(paymentRepository)).get(
      `/api/v1/merchants/${merchantId}/dashboard?preset=7d`,
    );
    expect(response.status).toBe(200);
    expect(response.body.grossRevenueMinor).toBe("10000");
    expect(paymentRepository.dashboard).toHaveBeenCalledWith(
      userId,
      merchantId,
      expect.objectContaining({
        currency: "USD",
        interval: {
          start: new Date("2026-01-01T00:00:00.000Z"),
          end: new Date("2026-01-08T00:00:00.000Z"),
        },
      }),
    );
  });

  it("validates date ranges, sorting, identifiers, and authentication", async () => {
    const application = build(repository());
    expect(
      (
        await request(application).get(
          `/api/v1/merchants/${merchantId}/dashboard?start=2026-01-10&end=2026-01-01`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(application).get(
          `/api/v1/merchants/${merchantId}/payments?sort=customer_email`,
        )
      ).status,
    ).toBe(400);
    expect((await request(application).get("/api/v1/merchants/not-a-uuid/payments")).status).toBe(
      400,
    );
    expect(
      (await request(build(repository(), false)).get(`/api/v1/merchants/${merchantId}/payments`))
        .status,
    ).toBe(401);
  });

  it("returns list, detail, and independently authorized event contracts", async () => {
    const paymentRepository = repository();
    const application = build(paymentRepository);
    expect(
      (await request(application).get(`/api/v1/merchants/${merchantId}/payments`)).body.total,
    ).toBe(1);
    expect(
      (await request(application).get(`/api/v1/merchants/${merchantId}/payments/${paymentId}`)).body
        .reference,
    ).toBe(payment.reference);
    expect(
      (
        await request(application).get(
          `/api/v1/merchants/${merchantId}/payments/${paymentId}/events`,
        )
      ).body,
    ).toEqual([event]);
    expect(paymentRepository.events).toHaveBeenCalledWith(userId, merchantId, paymentId);
  });

  it("uses sanitized and consistent tenant access errors", async () => {
    const hidden = repository({
      detail: vi.fn().mockResolvedValue({ access: "not_found" }),
    });
    const suspended = repository({
      list: vi.fn().mockResolvedValue({ access: "suspended" }),
    });
    const hiddenResponse = await request(build(hidden)).get(
      `/api/v1/merchants/${merchantId}/payments/${paymentId}`,
    );
    const suspendedResponse = await request(build(suspended)).get(
      `/api/v1/merchants/${merchantId}/payments`,
    );
    expect(hiddenResponse.status).toBe(404);
    expect(hiddenResponse.body).toEqual({ error: "Merchant not found" });
    expect(suspendedResponse.status).toBe(403);
    expect(suspendedResponse.body).toEqual({ error: "Merchant unavailable" });
  });
});
