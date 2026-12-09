import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../../config.js";
import { ReconciliationRetryTracker } from "../jobs/retry-tracker.js";
import { configurePaymentLinkRoutes } from "../payment-links/routes.js";
import { configureCryptoRoutes } from "./crypto/routes.js";
import { ProviderRegistry } from "./registry.js";
import {
  AmbiguousProviderError,
  DefiniteProviderError,
  ProviderUnavailableError,
  classifyProviderError,
  type CheckoutProvider,
} from "./types.js";

function stubProvider(id: CheckoutProvider["id"]): CheckoutProvider {
  return {
    id,
    createCheckout: vi.fn(),
    retrieveCheckout: vi.fn(),
    verifyWebhook: vi.fn(),
  };
}

describe("ProviderRegistry and error classification", () => {
  it("resolves historical providers independently of defaultProviderId and reports availability", () => {
    const simulator = stubProvider("local_simulator");
    const crypto = stubProvider("local_crypto");
    const registry = new ProviderRegistry({
      defaultProviderId: "local_crypto",
      providers: [
        { provider: simulator },
        { provider: crypto, accountScope: "flchain_test_instance_01" },
      ],
      unavailableReasons: {
        stripe_test: "stripe_credentials_unconfigured",
      },
    });

    expect(registry.getDefaultCheckoutProvider().id).toBe("local_crypto");
    expect(registry.get("local_simulator")).toBe(simulator);
    expect(registry.get("local_crypto")).toBe(crypto);
    expect(registry.get("stripe_test")).toBeUndefined();
    expect(registry.reconcilableProviderIds()).toEqual(["local_simulator", "local_crypto"]);

    const stripeAvail = registry.getAvailability("stripe_test");
    expect(stripeAvail).toEqual(
      expect.objectContaining({
        providerId: "stripe_test",
        configured: false,
        availableForCheckout: false,
        availableForReconciliation: false,
        unavailableReason: "stripe_credentials_unconfigured",
      }),
    );

    const cryptoAvail = registry.getAvailability("local_crypto");
    expect(cryptoAvail).toEqual(
      expect.objectContaining({
        configured: true,
        availableForCheckout: true,
        availableForReconciliation: true,
        accountScope: "flchain_test_instance_01",
      }),
    );

    const simAvail = registry.getAvailability("local_simulator");
    expect(simAvail).toEqual(
      expect.objectContaining({
        configured: true,
        availableForCheckout: false,
        availableForReconciliation: true,
      }),
    );

    expect(() => registry.require("stripe_test")).toThrow(ProviderUnavailableError);
    expect(() => registry.require("bogus_provider")).toThrow(ProviderUnavailableError);
  });

  it("rejects duplicate registrations or missing default provider", () => {
    const simulator = stubProvider("local_simulator");
    expect(
      () =>
        new ProviderRegistry({
          defaultProviderId: "local_simulator",
          providers: [{ provider: simulator }, { provider: simulator }],
        }),
    ).toThrow(/Duplicate/);

    expect(
      () =>
        new ProviderRegistry({
          defaultProviderId: "local_crypto",
          providers: [{ provider: simulator }],
        }),
    ).toThrow(/must be registered/);
  });

  it("classifies permanent, transient, and unconfigured errors deterministically", () => {
    expect(
      classifyProviderError(new ProviderUnavailableError("stripe_test", "provider_unconfigured")),
    ).toEqual({ kind: "unconfigured", code: "provider_unconfigured" });

    expect(
      classifyProviderError(
        new DefiniteProviderError("Incompatible chain", "chain_instance_mismatch"),
      ),
    ).toEqual({ kind: "permanent", code: "chain_instance_mismatch" });

    expect(
      classifyProviderError(new AmbiguousProviderError("RPC timed out", "rpc_unavailable")),
    ).toEqual({ kind: "transient", code: "rpc_unavailable" });

    expect(classifyProviderError(new Error("RPC getNetwork timed out"))).toEqual({
      kind: "transient",
      code: "network_timeout",
    });
  });
});

describe("ReconciliationRetryTracker", () => {
  it("applies exponential backoff for transient errors and escalates once ceiling is reached", () => {
    const tracker = new ReconciliationRetryTracker({
      local_crypto: {
        maxTransientAttempts: 3,
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
      },
    });

    const t0 = new Date("2026-12-04T00:00:00.000Z");
    const first = tracker.recordFailure(
      "sess-1",
      "local_crypto",
      "transient",
      "rpc_unavailable",
      t0,
    );
    expect(first.attempts).toBe(1);
    expect(first.quarantined).toBe(false);
    expect(first.nextRetryAt.getTime() - t0.getTime()).toBe(1_000);
    expect(tracker.shouldSkip("sess-1", new Date(t0.getTime() + 500)).skip).toBe(true);
    expect(tracker.shouldSkip("sess-1", new Date(t0.getTime() + 1_000)).skip).toBe(false);

    const t1 = new Date(t0.getTime() + 1_000);
    const second = tracker.recordFailure(
      "sess-1",
      "local_crypto",
      "transient",
      "rpc_unavailable",
      t1,
    );
    expect(second.attempts).toBe(2);
    expect(second.nextRetryAt.getTime() - t1.getTime()).toBe(2_000);

    const t2 = new Date(t1.getTime() + 2_000);
    const third = tracker.recordFailure(
      "sess-1",
      "local_crypto",
      "transient",
      "rpc_unavailable",
      t2,
    );
    expect(third.attempts).toBe(3);
    expect(third.quarantined).toBe(true);
    expect(third.escalatedToManualReview).toBe(true);
    expect(tracker.shouldSkip("sess-1", new Date(t2.getTime() + 5_000))).toEqual(
      expect.objectContaining({ skip: true, reason: "quarantined" }),
    );

    tracker.recordSuccess("sess-1");
    expect(tracker.shouldSkip("sess-1", t2).skip).toBe(false);
  });

  it("quarantines permanent poison sessions after bounded attempts and defers unconfigured providers", () => {
    const tracker = new ReconciliationRetryTracker({
      local_crypto: { maxPermanentAttempts: 2, permanentCooldownMs: 60_000 },
      stripe_test: { unconfiguredCooldownMs: 120_000 },
    });
    const now = new Date("2026-12-04T00:00:00.000Z");

    const p1 = tracker.recordFailure(
      "poison-1",
      "local_crypto",
      "permanent",
      "chain_instance_mismatch",
      now,
    );
    expect(p1.quarantined).toBe(false);
    expect(p1.escalatedToManualReview).toBe(true);

    const p2 = tracker.recordFailure(
      "poison-1",
      "local_crypto",
      "permanent",
      "chain_instance_mismatch",
      now,
    );
    expect(p2.quarantined).toBe(true);
    expect(tracker.getSkippedSessionIds(new Date(now.getTime() + 30_000)).has("poison-1")).toBe(
      true,
    );

    const u1 = tracker.recordFailure(
      "stripe-1",
      "stripe_test",
      "unconfigured",
      "provider_unconfigured",
      now,
    );
    expect(u1.quarantined).toBe(true);
    const diagnostics = tracker.getDiagnostics(now);
    expect(diagnostics.quarantinedSessions).toBe(2);
    expect(diagnostics.byProvider.local_crypto?.errorCodes.chain_instance_mismatch).toBe(1);
    expect(diagnostics.byProvider.stripe_test?.errorCodes.provider_unconfigured).toBe(1);
  });
});

describe("HTTP API semantics: observational GET vs explicit POST refresh", () => {
  it("keeps GET /api/v1/public/crypto/checkout/:sessionId strictly observational without calling reconcile", async () => {
    const reconcile = vi.fn();
    const reconcileDetailed = vi.fn();

    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve(rows),
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
      };
      return chain;
    };

    const intentRow = {
      intent: {
        id: "11111111-1111-4111-8111-111111111111",
        providerSessionId: "cs_crypto_observational000000000000",
        checkoutSessionId: "22222222-2222-4222-8222-222222222222",
        amountUsdMinor: 15000n,
        amountTokenAtomic: 150000000n,
        tokenAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
        receivingAddress: "0xAb2FeebB2C6D6094317402E1022063283aC6d502",
        chainId: 31337n,
        chainInstanceId: "flchain_test_instance_01",
        requiredConfirmations: 3,
        expiresAt: new Date("2026-12-05T00:00:00.000Z"),
      },
      checkout: { publicToken: "CCCCCCCCCCCCCCCCDDDDDDDDDDDDDDDD" },
      payment: { status: "pending" },
      link: { title: "Observational Invoice", description: null },
      merchant: { name: "Demo Merchant" },
    };

    let selectCount = 0;
    const mockDb = {
      select: () => {
        selectCount += 1;
        if (selectCount === 1) return makeChain([intentRow]);
        return makeChain([]);
      },
    };

    const app = express();
    app.use(express.json());
    configureCryptoRoutes(app, {
      database: mockDb as never,
      reconciliation: { reconcile, reconcileDetailed } as never,
      submitter: { sendTestTokens: vi.fn() } as never,
      config: {
        rpcUrl: "http://127.0.0.1:18545",
        chainId: 31337n,
        requestTimeoutMs: 5_000,
        tokenAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
        chainInstanceId: "flchain_test_instance_01",
        requiredConfirmations: 3,
        demoFundingEnabled: false,
        demoPrivateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
      },
      checkoutRateLimiter: { consume: async () => undefined } as never,
      allowedOrigins: new Set(["http://localhost:4173"]),
    });

    const response = await request(app)
      .get("/api/v1/public/crypto/checkout/cs_crypto_observational000000000000")
      .set("Origin", "http://localhost:4173");

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body.paymentStatus).toBe("pending");
    expect(reconcile).not.toHaveBeenCalled();
    expect(reconcileDetailed).not.toHaveBeenCalled();
  });

  it("exposes explicit POST /api/v1/public/checkout/:token/refresh while keeping GET status observational", async () => {
    const token = "CCCCCCCCCCCCCCCCDDDDDDDDDDDDDDDD";
    const checkoutId = "22222222-2222-4222-8222-222222222222";
    const reconcileDetailed = vi.fn().mockResolvedValue({
      checkoutSessionId: checkoutId,
      provider: "local_simulator",
      status: "created",
      outcome: "reconciled",
      diagnosticCode: null,
      retryable: false,
    });
    const publicStatus = vi.fn().mockResolvedValue({
      status: "succeeded",
      amountMinor: "2500",
      currency: "USD",
      paymentTitle: "Invoice",
      merchantName: "Demo Merchant",
      expiresAt: "2026-12-05T00:00:00.000Z",
      providerStatus: "created",
    });

    const app = express();
    app.use(express.json());
    configurePaymentLinkRoutes(app, {
      repository: {
        list: vi.fn(),
        create: vi.fn(),
        detail: vi.fn(),
        deactivate: vi.fn(),
        publicLink: vi.fn(),
        initiateCheckout: vi.fn(),
        publicStatus,
        findCheckoutSessionIdByToken: vi.fn().mockResolvedValue(checkoutId),
      },
      rateLimiter: { consume: async () => undefined },
      csrf: { csrfSynchronisedProtection: (_req, _res, next) => next() } as never,
      allowedOrigins: new Set(["http://localhost:4173"]),
      reconciliation: { reconcileDetailed },
    });

    const getResp = await request(app).get(`/api/v1/public/checkout/${token}/status`);
    expect(getResp.status).toBe(200);
    expect(getResp.headers["cache-control"]).toBe("private, no-store");
    expect(reconcileDetailed).not.toHaveBeenCalled();

    const postResp = await request(app)
      .post(`/api/v1/public/checkout/${token}/refresh`)
      .set("Origin", "http://localhost:4173")
      .send({});
    expect(postResp.status).toBe(200);
    expect(postResp.headers["cache-control"]).toBe("private, no-store");
    expect(postResp.body.status).toBe("succeeded");
    expect(reconcileDetailed).toHaveBeenCalledTimes(1);
    expect(reconcileDetailed).toHaveBeenCalledWith(checkoutId, expect.any(Date));

    const blockedOrigin = await request(app)
      .post(`/api/v1/public/checkout/${token}/refresh`)
      .set("Origin", "https://evil.example")
      .send({});
    expect(blockedOrigin.status).toBe(403);
  });

  it("defaults JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED to false until explicitly enabled", () => {
    const baseEnv = {
      DATABASE_URL: "postgres://flowledger:flowledger@127.0.0.1:5432/flowledger_test",
      REDIS_URL: "redis://127.0.0.1:6379/2",
      SESSION_SECRET: "a".repeat(40),
      PUBLIC_APP_URL: "http://localhost:4173",
      PAYMENT_PROVIDER: "simulator",
    };
    expect(parseEnv(baseEnv).JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED).toBe(false);
    expect(
      parseEnv({ ...baseEnv, JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED: "true" })
        .JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED,
    ).toBe(true);
  });
});
