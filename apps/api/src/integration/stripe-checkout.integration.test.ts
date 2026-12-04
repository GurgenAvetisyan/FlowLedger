import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../db/schema.js";
import {
  checkoutRequestFingerprint,
  DrizzlePaymentLinkRepository,
} from "../modules/payment-links/repository.js";
import { ProviderReconciliationService } from "../modules/payment-providers/reconciliation-service.js";
import type {
  CheckoutProvider,
  ProviderCheckoutSession,
} from "../modules/payment-providers/types.js";
import {
  AmbiguousProviderError,
  DefiniteProviderError,
} from "../modules/payment-providers/types.js";
import { ProviderWebhookService } from "../modules/payment-providers/webhook-service.js";
import { assertIsolatedIntegrationTargets } from "../testing/integration-safety.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
if (!databaseUrl || !redisUrl) {
  throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required for integration tests");
}

assertIsolatedIntegrationTargets(databaseUrl, redisUrl);

const pool = new pg.Pool({ connectionString: databaseUrl });
const database = drizzle(pool, { schema });

function providerSession(
  overrides: Partial<ProviderCheckoutSession> = {},
): ProviderCheckoutSession {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
  return {
    sessionId: `cs_test_${suffix}`,
    paymentIntentId: `pi_test_${suffix}`,
    url: `https://checkout.stripe.com/c/pay/cs_test_${suffix}`,
    expiresAt: new Date(Date.now() + 30 * 60 * 1_000),
    state: "open",
    paymentState: "unpaid",
    confirmedAt: null,
    amountMinor: 2_500n,
    currency: "USD",
    checkoutSessionId: "11111111-1111-4111-8111-111111111111",
    paymentId: "22222222-2222-4222-8222-222222222222",
    merchantId: "33333333-3333-4333-8333-333333333333",
    fee: { status: "pending" },
    ...overrides,
  };
}

function mockProvider(
  overrides: Partial<CheckoutProvider> & {
    createCheckout?: CheckoutProvider["createCheckout"];
    retrieveCheckout?: CheckoutProvider["retrieveCheckout"];
  } = {},
): CheckoutProvider {
  return {
    id: "stripe_test",
    createCheckout:
      overrides.createCheckout ??
      vi.fn(async (request) =>
        providerSession({
          checkoutSessionId: request.checkoutSessionId,
          paymentId: request.paymentId,
          merchantId: request.merchantId,
          amountMinor: request.amountMinor,
        }),
      ),
    retrieveCheckout: overrides.retrieveCheckout ?? vi.fn(),
    verifyWebhook: overrides.verifyWebhook ?? vi.fn(),
  };
}

async function createLinkTenant() {
  const user = await pool.query<{ id: string }>(
    "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
    [`stripe-${randomUUID()}@example.com`, "Stripe", "Tester", "hash"],
  );
  const merchant = await pool.query<{ id: string }>(
    "insert into merchants(name, slug, default_currency, status) values ($1, $2, $3, $4) returning id",
    ["Stripe Store", `stripe-store-${randomUUID()}`, "USD", "active"],
  );
  const userId = user.rows[0]!.id;
  const merchantId = merchant.rows[0]!.id;
  await pool.query("insert into merchant_members(merchant_id, user_id, role) values ($1, $2, $3)", [
    merchantId,
    userId,
    "owner",
  ]);
  const link = await pool.query<{ id: string; public_token: string }>(
    `insert into payment_links(
       merchant_id, reference, public_token, title, description, amount_minor, currency, status, created_by_user_id
     ) values ($1, $2, $3, $4, $5, $6, 'USD', 'active', $7)
     returning id, public_token`,
    [
      merchantId,
      `plink_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      randomUUID().replaceAll("-", ""),
      "Stripe Invoice",
      null,
      2500,
      userId,
    ],
  );
  return {
    userId,
    merchantId,
    linkId: link.rows[0]!.id,
    token: link.rows[0]!.public_token,
  };
}

describe("Stripe checkout real infrastructure", () => {
  beforeAll(async () => {
    await pool.query("drop schema if exists public cascade; create schema public");
    const migrationsDirectory = new URL("../../drizzle/", import.meta.url);
    const migrations = (await readdir(migrationsDirectory))
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort();
    for (const name of migrations) {
      const migration = await readFile(new URL(name, migrationsDirectory), "utf8");
      await pool.query(migration.replaceAll("--> statement-breakpoint", ""));
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it("creates one provider session under concurrent identical initiation", async () => {
    const tenant = await createLinkTenant();
    const createCheckout = vi.fn(async (request, key: string) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return providerSession({
        checkoutSessionId: request.checkoutSessionId,
        paymentId: request.paymentId,
        merchantId: request.merchantId,
        amountMinor: request.amountMinor,
        sessionId: `cs_test_${key.slice(-12)}`,
        url: `https://checkout.stripe.com/c/pay/cs_test_${key.slice(-12)}`,
      });
    });
    const repository = new DrizzlePaymentLinkRepository(database, mockProvider({ createCheckout }));
    const request = {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    };
    const [first, second] = await Promise.all([
      repository.initiateCheckout(tenant.token, request),
      repository.initiateCheckout(tenant.token, request),
    ]);
    expect(first.outcome === "created" || first.outcome === "existing").toBe(true);
    expect(second.outcome === "created" || second.outcome === "existing").toBe(true);
    if (first.outcome === "created" || first.outcome === "existing") {
      expect(first.value.redirectUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    }
    if (second.outcome === "created" || second.outcome === "existing") {
      expect(second.value.redirectUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    }
    const sessions = await pool.query(
      "select count(*)::int as total from payment_provider_sessions where merchant_id = $1",
      [tenant.merchantId],
    );
    const payments = await pool.query(
      "select count(*)::int as total from payments where merchant_id = $1 and provider = 'stripe_test'",
      [tenant.merchantId],
    );
    expect(sessions.rows[0]!.total).toBe(1);
    expect(payments.rows[0]!.total).toBe(1);
    expect(createCheckout.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("keeps ambiguous provider outcomes recoverable without duplicate payments", async () => {
    const tenant = await createLinkTenant();
    const createCheckout = vi
      .fn()
      .mockRejectedValueOnce(new AmbiguousProviderError())
      .mockImplementation(async (request) =>
        providerSession({
          checkoutSessionId: request.checkoutSessionId,
          paymentId: request.paymentId,
          merchantId: request.merchantId,
          amountMinor: request.amountMinor,
        }),
      );
    const repository = new DrizzlePaymentLinkRepository(database, mockProvider({ createCheckout }));
    const request = {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    };
    const first = await repository.initiateCheckout(tenant.token, request);
    expect(first).toEqual(
      expect.objectContaining({
        outcome: "created",
        value: expect.objectContaining({ providerStatus: "indeterminate", redirectUrl: null }),
      }),
    );
    const recovered = await repository.initiateCheckout(tenant.token, request);
    expect(recovered.outcome).toBe("existing");
    if (recovered.outcome !== "existing") throw new Error("expected existing checkout");
    expect(recovered.value.providerStatus).toBe("created");
    expect(recovered.value.redirectUrl).toMatch(
      /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/,
    );
    const payments = await pool.query(
      "select count(*)::int as total from payments where merchant_id = $1",
      [tenant.merchantId],
    );
    expect(payments.rows[0]!.total).toBe(1);
  });

  it("marks definite provider rejection without creating a payable redirect", async () => {
    const tenant = await createLinkTenant();
    const repository = new DrizzlePaymentLinkRepository(
      database,
      mockProvider({
        createCheckout: vi.fn().mockRejectedValue(new DefiniteProviderError()),
      }),
    );
    const result = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    expect(result).toEqual(
      expect.objectContaining({
        outcome: "created",
        value: expect.objectContaining({ providerStatus: "failed", redirectUrl: null }),
      }),
    );
    const payment = await pool.query<{ status: string }>(
      "select status from payments where merchant_id = $1",
      [tenant.merchantId],
    );
    expect(payment.rows[0]!.status).toBe("failed");
  });

  it("deduplicates webhook deliveries and recognizes revenue once", async () => {
    const tenant = await createLinkTenant();
    const provider = mockProvider();
    const repository = new DrizzlePaymentLinkRepository(database, provider);
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    expect(created.outcome).toBe("created");
    if (created.outcome !== "created") throw new Error("expected created checkout");
    expect(created.value.providerStatus).toBe("created");
    expect(created.value.redirectUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const operation = await pool.query<{
      provider_session_id: string;
      payment_id: string;
      checkout_session_id: string;
      provider_payment_intent_id: string | null;
      status: string;
    }>(
      `select provider_session_id, payment_id, checkout_session_id, provider_payment_intent_id, status
       from payment_provider_sessions
       where merchant_id = $1
       order by created_at desc
       limit 1`,
      [tenant.merchantId],
    );
    const row = operation.rows[0]!;
    expect(row.status).toBe("created");
    expect(row.provider_session_id).toMatch(/^cs_test_/);
    const retrieveCheckout = vi.fn().mockResolvedValue(
      providerSession({
        sessionId: row.provider_session_id,
        paymentIntentId: row.provider_payment_intent_id,
        state: "complete",
        paymentState: "paid",
        confirmedAt: new Date("2026-03-01T12:00:00.000Z"),
        checkoutSessionId: row.checkout_session_id,
        paymentId: row.payment_id,
        merchantId: tenant.merchantId,
        amountMinor: 2_500n,
        fee: { status: "known", amountMinor: 75n, currency: "USD" },
      }),
    );
    const webhookProvider = mockProvider({ retrieveCheckout });
    const webhooks = new ProviderWebhookService(database, webhookProvider);
    const event = {
      id: "evt_test_duplicate",
      type: "checkout.session.completed",
      livemode: false,
      accountId: null,
      objectId: row.provider_session_id,
    };
    await Promise.all([webhooks.process(event), webhooks.process(event)]);
    await webhooks.process({
      ...event,
      id: "evt_test_equivalent",
      type: "checkout.session.async_payment_succeeded",
    });

    const payment = await pool.query<{
      status: string;
      fee_minor: string;
      fee_status: string;
      succeeded_at: Date | null;
    }>("select status, fee_minor::text, fee_status, succeeded_at from payments where id = $1", [
      row.payment_id,
    ]);
    const events = await pool.query<{ total: number }>(
      "select count(*)::int as total from payment_events where payment_id = $1 and new_status = 'succeeded'",
      [row.payment_id],
    );
    const webhookRows = await pool.query<{ outcome: string; diagnostic_code: string | null }>(
      `select outcome, diagnostic_code
       from webhook_events
       where provider_event_id in ('evt_test_duplicate', 'evt_test_equivalent')
       order by provider_event_id`,
    );
    expect(webhookRows.rows).toEqual([
      { outcome: "processed", diagnostic_code: null },
      { outcome: "processed", diagnostic_code: null },
    ]);
    expect(payment.rows[0]).toEqual(
      expect.objectContaining({
        status: "succeeded",
        fee_minor: "75",
        fee_status: "known",
      }),
    );
    expect(payment.rows[0]!.succeeded_at).not.toBeNull();
    expect(events.rows[0]!.total).toBe(1);
  });

  it("quarantines amount mismatches and preserves local expiration until provider confirmation", async () => {
    const tenant = await createLinkTenant();
    const provider = mockProvider();
    const repository = new DrizzlePaymentLinkRepository(database, provider);
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error("expected created checkout");
    expect(created.value.providerStatus).toBe("created");
    const operation = await pool.query<{
      provider_session_id: string;
      payment_id: string;
      checkout_session_id: string;
      provider_payment_intent_id: string | null;
    }>(
      `select provider_session_id, payment_id, checkout_session_id, provider_payment_intent_id
       from payment_provider_sessions
       where merchant_id = $1
       order by created_at desc
       limit 1`,
      [tenant.merchantId],
    );
    const row = operation.rows[0]!;
    expect(row.provider_session_id).toMatch(/^cs_test_/);
    await pool.query(
      `update checkout_sessions
       set expires_at = created_at + interval '1 second', updated_at = now()
       where id = $1`,
      [row.checkout_session_id],
    );
    await pool.query("update payments set status = 'expired', updated_at = now() where id = $1", [
      row.payment_id,
    ]);
    await pool.query(
      `insert into payment_events(payment_id, previous_status, new_status, event_type)
       values ($1, 'pending', 'expired', 'status_changed')`,
      [row.payment_id],
    );

    const webhooks = new ProviderWebhookService(
      database,
      mockProvider({
        retrieveCheckout: vi.fn().mockResolvedValue(
          providerSession({
            sessionId: row.provider_session_id,
            paymentIntentId: row.provider_payment_intent_id,
            state: "complete",
            paymentState: "paid",
            confirmedAt: new Date(),
            checkoutSessionId: row.checkout_session_id,
            paymentId: row.payment_id,
            merchantId: tenant.merchantId,
            amountMinor: 9_999n,
          }),
        ),
      }),
    );
    await webhooks.process({
      id: "evt_test_mismatch",
      type: "checkout.session.completed",
      livemode: false,
      accountId: null,
      objectId: row.provider_session_id,
    });
    const mismatched = await pool.query<{
      status: string;
      outcome: string;
      diagnostic_code: string | null;
    }>(
      `select p.status, w.outcome, w.diagnostic_code
       from payments p
       join webhook_events w on w.provider_event_id = 'evt_test_mismatch'
       where p.id = $1`,
      [row.payment_id],
    );
    expect(mismatched.rows[0]).toEqual({
      status: "expired",
      outcome: "quarantined",
      diagnostic_code: "correlation_mismatch",
    });

    const confirm = new ProviderWebhookService(
      database,
      mockProvider({
        retrieveCheckout: vi.fn().mockResolvedValue(
          providerSession({
            sessionId: row.provider_session_id,
            paymentIntentId: row.provider_payment_intent_id,
            state: "complete",
            paymentState: "paid",
            confirmedAt: new Date("2026-03-01T13:00:00.000Z"),
            checkoutSessionId: row.checkout_session_id,
            paymentId: row.payment_id,
            merchantId: tenant.merchantId,
            amountMinor: 2_500n,
            fee: { status: "known", amountMinor: 80n, currency: "USD" },
          }),
        ),
      }),
    );
    await confirm.process({
      id: "evt_test_late_success",
      type: "checkout.session.completed",
      livemode: false,
      accountId: null,
      objectId: row.provider_session_id,
    });
    const payment = await pool.query<{ status: string; fee_minor: string }>(
      "select status, fee_minor::text from payments where id = $1",
      [row.payment_id],
    );
    const late = await pool.query<{ outcome: string; diagnostic_code: string | null }>(
      "select outcome, diagnostic_code from webhook_events where provider_event_id = 'evt_test_late_success'",
    );
    expect(late.rows[0]).toEqual({ outcome: "processed", diagnostic_code: null });
    expect(payment.rows[0]).toEqual({ status: "succeeded", fee_minor: "80" });
  });

  it("reconciles indeterminate provider setup without creating a second payable session", async () => {
    const tenant = await createLinkTenant();
    let createdPaymentIntentId: string | null = null;
    const createCheckout = vi
      .fn()
      .mockRejectedValueOnce(new AmbiguousProviderError())
      .mockImplementation(async (request) => {
        const createdSession = providerSession({
          checkoutSessionId: request.checkoutSessionId,
          paymentId: request.paymentId,
          merchantId: request.merchantId,
          amountMinor: request.amountMinor,
        });
        createdPaymentIntentId = createdSession.paymentIntentId;
        return createdSession;
      });
    const provider = mockProvider({ createCheckout });
    const repository = new DrizzlePaymentLinkRepository(database, provider);
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error("expected created checkout");
    const operation = await pool.query<{
      id: string;
      checkout_session_id: string;
      payment_id: string;
      request_fingerprint: string;
    }>(
      `select id, checkout_session_id, payment_id, request_fingerprint
       from payment_provider_sessions
       where merchant_id = $1`,
      [tenant.merchantId],
    );
    const retrieveCheckout = vi.fn().mockImplementation(async (sessionId: string) =>
      providerSession({
        sessionId,
        paymentIntentId: createdPaymentIntentId,
        checkoutSessionId: operation.rows[0]!.checkout_session_id,
        paymentId: operation.rows[0]!.payment_id,
        merchantId: tenant.merchantId,
        amountMinor: 2_500n,
        state: "open",
        paymentState: "unpaid",
      }),
    );
    const webhooks = new ProviderWebhookService(database, mockProvider({ retrieveCheckout }));
    const reconciliation = new ProviderReconciliationService(database, provider, webhooks);
    const status = await reconciliation.reconcile(operation.rows[0]!.checkout_session_id);
    expect(status).toBe("created");
    expect(createCheckout).toHaveBeenCalledTimes(2);
    expect(operation.rows[0]!.request_fingerprint).toHaveLength(64);
    const sessions = await pool.query(
      "select count(*)::int as total from payment_provider_sessions where merchant_id = $1",
      [tenant.merchantId],
    );
    expect(sessions.rows[0]!.total).toBe(1);
  });
});
