import { describe, expect, it } from "vitest";
import {
  authResponseSchema,
  healthResponseSchema,
  loginRequestSchema,
  registerRequestSchema,
  readinessResponseSchema,
  membershipRoleSchema,
  dashboardMetricsSchema,
  monetaryValueSchema,
  paymentListQuerySchema,
  positiveMonetaryValueSchema,
  checkoutInitiationSchema,
  createPaymentLinkSchema,
  idempotencyKeySchema,
  paymentLinkListQuerySchema,
  publicPaymentLinkSchema,
  publicTokenSchema,
  insightsAskRequestSchema,
  insightsNarrativeResponseSchema,
  insightsPeriodQuerySchema,
  createInvestigationRequestSchema,
  evidenceIdSchema,
  operationsToolNameSchema,
  changePasswordRequestSchema,
  cryptoPaymentItemSchema,
  customerSummarySchema,
  settingsPaymentConfigSchema,
} from "./index.js";

describe("shared operational schemas", () => {
  it("accepts valid health and every valid readiness state", () => {
    expect(healthResponseSchema.parse({ status: "ok", version: "0.1.0" })).toEqual({
      status: "ok",
      version: "0.1.0",
    });
    const states = [
      { status: "ready", checks: { postgres: "up", redis: "up" } },
      { status: "not_ready", checks: { postgres: "down", redis: "up" } },
      { status: "not_ready", checks: { postgres: "up", redis: "down" } },
      { status: "not_ready", checks: { postgres: "down", redis: "down" } },
    ];

    for (const state of states) {
      expect(readinessResponseSchema.parse(state)).toEqual(state);
    }
  });

  it("rejects malformed or contradictory operational payloads", () => {
    expect(healthResponseSchema.safeParse({ status: "ok", version: "" }).success).toBe(false);
    const invalidStates = [
      {
        status: "ready",
        checks: { postgres: "unknown", redis: "up" },
      },
      {
        status: "ready",
        checks: { postgres: "down", redis: "up" },
      },
      {
        status: "not_ready",
        checks: { postgres: "up", redis: "up" },
      },
    ];

    for (const state of invalidStates) {
      expect(readinessResponseSchema.safeParse(state).success).toBe(false);
    }
  });
});

describe("shared payment contracts", () => {
  it("preserves exact monetary values as canonical decimal integer strings", () => {
    expect(monetaryValueSchema.parse("9007199254740993000")).toBe("9007199254740993000");
    for (const value of ["-1", "1.25", "01", "", 100]) {
      expect(monetaryValueSchema.safeParse(value).success).toBe(false);
    }
    expect(positiveMonetaryValueSchema.safeParse("0").success).toBe(false);
  });

  it("validates bounded fixed-USD payment links and secure public identifiers", () => {
    expect(
      createPaymentLinkSchema.parse({
        title: "Fictional order",
        amountMinor: "100",
        currency: "USD",
      }),
    ).toMatchObject({ amountMinor: "100", currency: "USD" });
    for (const amountMinor of ["99", "100000001"]) {
      expect(
        createPaymentLinkSchema.safeParse({
          title: "Fictional order",
          amountMinor,
          currency: "USD",
        }).success,
      ).toBe(false);
    }
    expect(
      createPaymentLinkSchema.safeParse({
        title: "Fictional order",
        amountMinor: "100",
        currency: "EUR",
      }).success,
    ).toBe(false);
    expect(publicTokenSchema.safeParse("A".repeat(32)).success).toBe(true);
    expect(publicTokenSchema.safeParse("predictable").success).toBe(false);
    expect(idempotencyKeySchema.safeParse("logical-attempt-01").success).toBe(true);
    expect(idempotencyKeySchema.safeParse("short").success).toBe(false);
  });

  it("keeps checkout input narrow and public payment-link output free of private fields", () => {
    expect(checkoutInitiationSchema.parse({ customerEmail: " Customer@Example.com " })).toEqual({
      customerEmail: "customer@example.com",
    });
    for (const tampered of [
      { amountMinor: "1" },
      { currency: "EUR" },
      { merchantId: "00000000-0000-4000-8000-000000000001" },
    ]) {
      expect(checkoutInitiationSchema.safeParse(tampered).success).toBe(false);
    }
    expect(
      publicPaymentLinkSchema.safeParse({
        merchantName: "Fictional Store",
        title: "Sandbox order",
        description: null,
        amountMinor: "2500",
        currency: "USD",
        status: "active",
        expiresAt: null,
        merchantId: "00000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(false);
  });

  it("applies bounded payment-link pagination defaults and effective status filters", () => {
    expect(paymentLinkListQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(paymentLinkListQuerySchema.parse({ status: "expired", page: "2" })).toEqual({
      status: "expired",
      page: 2,
      pageSize: 20,
    });
    expect(paymentLinkListQuerySchema.safeParse({ status: "deleted" }).success).toBe(false);
    expect(paymentLinkListQuerySchema.safeParse({ pageSize: "101" }).success).toBe(false);
  });

  it("parses allowlisted payment filters and rejects invalid sorting", () => {
    expect(
      paymentListQuerySchema.parse({
        status: "pending,succeeded",
        paymentMethod: "card",
        page: "2",
      }),
    ).toMatchObject({
      status: ["pending", "succeeded"],
      paymentMethod: ["card"],
      sort: "created_at",
      direction: "desc",
      page: 2,
      pageSize: 25,
    });
    expect(paymentListQuerySchema.safeParse({ sort: "customer_email" }).success).toBe(false);
  });

  it("represents an unavailable success rate explicitly", () => {
    const parsed = dashboardMetricsSchema.parse({
      merchantId: "00000000-0000-4000-8000-000000000001",
      currency: "USD",
      interval: {
        start: "2026-01-01T00:00:00.000Z",
        end: "2026-01-02T00:00:00.000Z",
      },
      grossRevenueMinor: "0",
      netRevenueMinor: "0",
      totalFeesMinor: "0",
      totalPayments: 0,
      successfulPayments: 0,
      failedPayments: 0,
      pendingPayments: 0,
      successRate: null,
      previousPeriod: {
        grossRevenueMinor: "0",
        netRevenueMinor: "0",
        totalPayments: 0,
        grossRevenueChangePercent: null,
        totalPaymentsChangePercent: null,
      },
      revenueByDay: [{ date: "2026-01-01", grossRevenueMinor: "0" }],
      paymentMethodDistribution: [],
      recentPayments: [],
    });
    expect(parsed.successRate).toBeNull();
  });
});

describe("shared authentication schemas", () => {
  it("normalizes email and accepts passwords without composition rules", () => {
    expect(
      registerRequestSchema.parse({
        email: "  OWNER@Example.COM ",
        password: "correct horse battery staple",
        firstName: "  Ada ",
        lastName: " Lovelace ",
        merchantName: "Ledger Store",
      }).email,
    ).toBe("owner@example.com");
    expect(
      loginRequestSchema.safeParse({
        email: "owner@example.com",
        password: "............",
      }).success,
    ).toBe(true);
  });

  it("rejects short, oversized, extra, and contradictory auth data", () => {
    expect(
      registerRequestSchema.safeParse({
        email: "owner@example.com",
        password: "short",
        firstName: "Ada",
        lastName: "Lovelace",
        merchantName: "Store",
      }).success,
    ).toBe(false);
    expect(
      loginRequestSchema.safeParse({
        email: "owner@example.com",
        password: "x".repeat(129),
        unexpected: true,
      }).success,
    ).toBe(false);
    expect(
      authResponseSchema.safeParse({
        user: {
          id: "00000000-0000-4000-8000-000000000001",
          email: "owner@example.com",
          firstName: "Ada",
          lastName: "Lovelace",
          status: "deleted",
          createdAt: new Date().toISOString(),
        },
        memberships: [],
      }).success,
    ).toBe(false);
    expect(membershipRoleSchema.safeParse("member").success).toBe(false);
    for (const role of ["owner", "admin", "viewer"]) {
      expect(membershipRoleSchema.safeParse(role).success).toBe(true);
    }
    expect(
      registerRequestSchema.safeParse({
        email: "owner@example.com",
        password: "correct horse battery staple",
        firstName: "Ada",
        lastName: "Lovelace",
        merchantName: "Store",
        role: "owner",
        defaultCurrency: "EUR",
      }).success,
    ).toBe(false);
    expect(
      authResponseSchema.safeParse({
        user: {
          id: "00000000-0000-4000-8000-000000000001",
          email: "owner@example.com",
          firstName: "Ada",
          lastName: "Lovelace",
          status: "active",
          createdAt: new Date().toISOString(),
          passwordHash: "must-not-leak",
        },
        memberships: [],
      }).success,
    ).toBe(false);
  });
});

describe("shared financial insights schemas", () => {
  it("validates bounded period queries and assistant questions", () => {
    expect(insightsPeriodQuerySchema.parse({ preset: "7d" })).toEqual({
      preset: "7d",
      currency: "USD",
    });
    expect(insightsPeriodQuerySchema.safeParse({ preset: "7d", start: "2026-01-01" }).success).toBe(
      false,
    );
    expect(
      insightsPeriodQuerySchema.safeParse({ start: "2026-01-01", end: "2026-01-08" }).success,
    ).toBe(true);
    expect(insightsAskRequestSchema.safeParse({ question: "   " }).success).toBe(false);
    expect(insightsAskRequestSchema.safeParse({ question: "x".repeat(1001) }).success).toBe(false);
    expect(
      insightsAskRequestSchema.parse({
        question: "  How much revenue did my business generate? ",
        preset: "30d",
      }),
    ).toEqual({
      question: "How much revenue did my business generate?",
      preset: "30d",
      currency: "USD",
    });
  });

  it("rejects non-finite scores, unknown statuses, and unexpected fields in narrative output", () => {
    const valid = {
      status: "answered",
      providerMode: "rules",
      authoritativeProvider: "rules",
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      model: null,
      category: "revenue_overview",
      claimIds: ["revenue_recorded"],
      summary: "Recorded gross revenue is $100.00.",
      modelNote: null,
      sections: [
        {
          title: "Revenue",
          statement: "Gross successful revenue was $100.00.",
          factIds: ["revenue.current"],
        },
      ],
      evidenceFactIds: ["revenue.current"],
      recommendationIds: ["no_immediate_action"],
      suggestedActions: ["Continue monitoring payment reconciliation."],
      dataLimitations: [],
      disclaimer: "Rules-based deterministic financial analysis. Analytical aid only.",
      generatedAt: "2026-12-01T12:00:00.000Z",
      contextFingerprint: "a".repeat(64),
      contextSchemaVersion: "1.0",
      promptTemplateVersion: "2026-12-02.v3",
      usage: null,
    };
    expect(insightsNarrativeResponseSchema.parse(valid)).toEqual(valid);
    expect(
      insightsNarrativeResponseSchema.safeParse({ ...valid, status: "invented" }).success,
    ).toBe(false);
    expect(
      insightsNarrativeResponseSchema.safeParse({ ...valid, claimIds: ["unknown_claim"] }).success,
    ).toBe(false);
    expect(insightsNarrativeResponseSchema.safeParse({ ...valid, extraField: true }).success).toBe(
      false,
    );
  });

  it("enforces strict Operations Agent request, tool allowlist, and evidence ID schemas", () => {
    expect(createInvestigationRequestSchema.parse({ question: "  Check queue depth  " })).toEqual({
      question: "Check queue depth",
    });
    expect(
      createInvestigationRequestSchema.safeParse({
        question: "Check health",
        providerUrl: "http://evil.invalid",
      }).success,
    ).toBe(false);
    expect(createInvestigationRequestSchema.safeParse({ question: "ab" }).success).toBe(false);
    expect(createInvestigationRequestSchema.safeParse({ question: "a".repeat(1001) }).success).toBe(
      false,
    );
    expect(operationsToolNameSchema.safeParse("get_service_health").success).toBe(true);
    expect(operationsToolNameSchema.safeParse("execute_shell").success).toBe(false);
    expect(evidenceIdSchema.safeParse("ev_get_queue_metrics_1").success).toBe(true);
    expect(evidenceIdSchema.safeParse("fabricated_id").success).toBe(false);
  });

  it("enforces strict Crypto, Customer, and Settings transport contracts", () => {
    const baseItem = {
      id: "11111111-1111-4111-8111-111111111111",
      merchantId: "22222222-2222-4222-8222-222222222222",
      reference: "pay_seed_12345678",
      amountMinor: "4500",
      currency: "USD",
      status: "processing",
      provider: "sandbox",
      isBlockchainBacked: false,
      customerName: null,
      customerEmail: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      succeededAt: null,
      providerSessionStatus: null,
      investigationRequired: false,
      crypto: null,
    };
    expect(cryptoPaymentItemSchema.parse(baseItem)).toEqual(baseItem);
    // Reject fabricated blockchain evidence on seeded sandbox payment
    expect(
      cryptoPaymentItemSchema.safeParse({
        ...baseItem,
        crypto: {
          networkName: "FlowLedger Local Anvil",
          chainId: "31337",
          chainInstanceId: "flchain_test12345",
          tokenSymbol: "mUSDC",
          tokenAddress: `0x${"1".repeat(40)}`,
          receivingAddress: `0x${"2".repeat(40)}`,
          amountTokenAtomic: "45000000",
          amountTokenDisplay: "45.00",
          txHash: null,
          confirmationsObserved: 0,
          requiredConfirmations: 3,
          confirmationState: null,
          observedAt: null,
          confirmedAt: null,
          diagnosticCode: null,
          evidenceCount: 0,
        },
      }).success,
    ).toBe(false);

    expect(
      customerSummarySchema.parse({
        email: "buyer@example.com",
        name: "Buyer",
        confirmedVolumeMinor: "12500",
        currency: "USD",
        confirmedPaymentCount: 2,
        totalPaymentCount: 3,
        lastPaymentAt: "2026-12-02T10:00:00.000Z",
        firstPaymentAt: "2026-12-01T10:00:00.000Z",
      }).confirmedVolumeMinor,
    ).toBe("12500");

    expect(
      settingsPaymentConfigSchema.safeParse({
        sandboxMode: true,
        activeCheckoutProvider: "local_simulator",
        providers: [],
        crypto: {
          networkName: "FlowLedger Local Anvil",
          chainId: "31337",
          tokenSymbol: "mUSDC",
          tokenName: "FlowLedger Test USD",
          tokenDecimals: 6,
          configured: false,
          requiredConfirmations: 3,
          demoFundingEnabled: false,
          disclosure: "Fictional local token.",
        },
        stripeSecretKey: "sk_test_should_never_be_allowed",
      }).success,
    ).toBe(false);

    expect(
      changePasswordRequestSchema.safeParse({
        currentPassword: "old-password-1234",
        newPassword: "old-password-1234",
      }).success,
    ).toBe(false);
    expect(
      changePasswordRequestSchema.safeParse({
        currentPassword: "old-password-1234",
        newPassword: "short",
      }).success,
    ).toBe(false);
    expect(
      changePasswordRequestSchema.parse({
        currentPassword: "old-password-1234",
        newPassword: "new-password-5678",
      }),
    ).toEqual({
      currentPassword: "old-password-1234",
      newPassword: "new-password-5678",
    });
  });
});
