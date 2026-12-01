import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import express from "express";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import * as schema from "../db/schema.js";
import {
  checkoutRequestFingerprint,
  DrizzlePaymentLinkRepository,
} from "../modules/payment-links/repository.js";
import {
  createNodeRedisKeyValueStore,
  SimulatorCoordinationStore,
} from "../modules/payment-providers/simulator/coordination.js";
import {
  LocalPaymentSimulator,
  simulatedFeeMinor,
} from "../modules/payment-providers/simulator/provider.js";
import { configureSimulatorRoutes } from "../modules/payment-providers/simulator/routes.js";
import { configureStripeWebhookRoute } from "../modules/payment-providers/stripe/webhook-route.js";
import { ProviderWebhookService } from "../modules/payment-providers/webhook-service.js";
import { createRedis } from "../redis/client.js";
import { createLogger } from "../logger.js";
import { assertIsolatedIntegrationTargets } from "../testing/integration-safety.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
if (!databaseUrl || !redisUrl) {
  throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required for integration tests");
}

assertIsolatedIntegrationTargets(databaseUrl, redisUrl);

const pool = new pg.Pool({ connectionString: databaseUrl });
const database = drizzle(pool, { schema });
const redis = createRedis(redisUrl, {
  connectTimeoutMs: 2_000,
  pingTimeoutMs: 1_000,
  reconnectMaxAttempts: 2,
  reconnectBaseDelayMs: 50,
  reconnectMaxDelayMs: 200,
  logger: createLogger("silent"),
});
const coordination = new SimulatorCoordinationStore(createNodeRedisKeyValueStore(redis.client));
const PUBLIC_APP_URL = "http://localhost:4173";
const WEBHOOK_SECRET = "simulator-webhook-secret-with-32-chars-min";

function createSimulator() {
  return new LocalPaymentSimulator(database, {
    publicAppUrl: PUBLIC_APP_URL,
    webhookSecret: WEBHOOK_SECRET,
    coordination,
  });
}

async function createLinkTenant() {
  const user = await pool.query<{ id: string }>(
    "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
    [`sim-${randomUUID()}@example.com`, "Sim", "Tester", "hash"],
  );
  const merchant = await pool.query<{ id: string }>(
    "insert into merchants(name, slug, default_currency, status) values ($1, $2, $3, $4) returning id",
    ["Simulator Store", `sim-store-${randomUUID()}`, "USD", "active"],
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
      "Simulator Invoice",
      null,
      2500,
      userId,
    ],
  );
  return {
    userId,
    merchantId,
    token: link.rows[0]!.public_token,
  };
}

describe("Local payment simulator real infrastructure", () => {
  beforeAll(async () => {
    await redis.connect();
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
    await redis.close();
    await pool.end();
  });

  it("creates successful simulated payments with deterministic fees and revenue updates", async () => {
    const tenant = await createLinkTenant();
    const simulator = createSimulator();
    const repository = new DrizzlePaymentLinkRepository(database, simulator);
    const webhooks = new ProviderWebhookService(database, simulator);
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    expect(created.outcome).toBe("created");
    if (created.outcome !== "created") throw new Error("expected created checkout");
    expect(created.value.mode).toBe("local_simulator");
    expect(created.value.redirectUrl).toMatch(
      /^http:\/\/localhost:4173\/simulator\/checkout\/cs_sim_/,
    );
    const sessionId = new URL(created.value.redirectUrl!).pathname.split("/").at(-1)!;
    const applied = await simulator.applyScenario(sessionId, "succeed");
    for (const event of applied.events) await webhooks.process(event);

    const payment = await pool.query<{
      status: string;
      fee_minor: string;
      fee_status: string;
      provider: string;
      amount_minor: string;
    }>(
      "select status, fee_minor::text, fee_status, provider, amount_minor::text from payments where merchant_id = $1",
      [tenant.merchantId],
    );
    expect(payment.rows[0]).toEqual(
      expect.objectContaining({
        status: "succeeded",
        fee_status: "known",
        provider: "local_simulator",
        amount_minor: "2500",
        fee_minor: simulatedFeeMinor(2500n).toString(),
      }),
    );
  });

  it("supports failed, pending, expired, duplicate, and out-of-order deliveries", async () => {
    const simulator = createSimulator();
    const repository = new DrizzlePaymentLinkRepository(database, simulator);
    const webhooks = new ProviderWebhookService(database, simulator);

    const failTenant = await createLinkTenant();
    const failedCheckout = await repository.initiateCheckout(failTenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (failedCheckout.outcome !== "created") throw new Error("expected created checkout");
    const failSession = new URL(failedCheckout.value.redirectUrl!).pathname.split("/").at(-1)!;
    for (const event of (await simulator.applyScenario(failSession, "fail")).events) {
      await webhooks.process(event);
    }
    expect(
      (
        await pool.query<{ status: string }>("select status from payments where merchant_id = $1", [
          failTenant.merchantId,
        ])
      ).rows[0]!.status,
    ).toBe("failed");

    const pendingTenant = await createLinkTenant();
    const pendingCheckout = await repository.initiateCheckout(pendingTenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (pendingCheckout.outcome !== "created") throw new Error("expected created checkout");
    const pendingSession = new URL(pendingCheckout.value.redirectUrl!).pathname.split("/").at(-1)!;
    for (const event of (await simulator.applyScenario(pendingSession, "pending")).events) {
      await webhooks.process(event);
    }
    expect(
      (
        await pool.query<{ status: string }>("select status from payments where merchant_id = $1", [
          pendingTenant.merchantId,
        ])
      ).rows[0]!.status,
    ).toBe("processing");

    const expireTenant = await createLinkTenant();
    const expireCheckout = await repository.initiateCheckout(expireTenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (expireCheckout.outcome !== "created") throw new Error("expected created checkout");
    const expireSession = new URL(expireCheckout.value.redirectUrl!).pathname.split("/").at(-1)!;
    for (const event of (await simulator.applyScenario(expireSession, "expire")).events) {
      await webhooks.process(event);
    }
    expect(
      (
        await pool.query<{ status: string }>("select status from payments where merchant_id = $1", [
          expireTenant.merchantId,
        ])
      ).rows[0]!.status,
    ).toBe("expired");

    const duplicateTenant = await createLinkTenant();
    const duplicateCheckout = await repository.initiateCheckout(duplicateTenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (duplicateCheckout.outcome !== "created") throw new Error("expected created checkout");
    const duplicateSession = new URL(duplicateCheckout.value.redirectUrl!).pathname
      .split("/")
      .at(-1)!;
    const first = await simulator.applyScenario(duplicateSession, "succeed");
    for (const event of first.events) await webhooks.process(event);
    const duplicate = await simulator.applyScenario(duplicateSession, "duplicate_last_event");
    for (const event of duplicate.events) await webhooks.process(event);
    const webhookRows = await pool.query<{ total: number }>(
      "select count(*)::int as total from webhook_events where provider = 'local_simulator'",
    );
    expect(webhookRows.rows[0]!.total).toBeGreaterThanOrEqual(1);
    expect(
      (
        await pool.query<{ status: string }>("select status from payments where merchant_id = $1", [
          duplicateTenant.merchantId,
        ])
      ).rows[0]!.status,
    ).toBe("succeeded");

    const orderTenant = await createLinkTenant();
    const orderCheckout = await repository.initiateCheckout(orderTenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (orderCheckout.outcome !== "created") throw new Error("expected created checkout");
    const orderSession = new URL(orderCheckout.value.redirectUrl!).pathname.split("/").at(-1)!;
    for (const event of (
      await simulator.applyScenario(orderSession, "out_of_order_expire_then_pay")
    ).events) {
      await webhooks.process(event);
    }
    expect(
      (
        await pool.query<{ status: string }>("select status from payments where merchant_id = $1", [
          orderTenant.merchantId,
        ])
      ).rows[0]!.status,
    ).toBe("succeeded");
  });

  it("rejects invalid simulator signatures and keeps simulator routes off in Stripe mode", async () => {
    const simulator = createSimulator();
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_sim_invalid",
        type: "checkout.session.completed",
        livemode: false,
        data: { object: { id: "cs_sim_example" } },
      }),
      "utf8",
    );
    const now = Math.floor(Date.now() / 1_000);
    expect(() => simulator.verifyWebhook(payload, `t=${now},v1=deadbeef`)).toThrow(
      /Invalid simulator webhook signature/,
    );
    expect(() => simulator.verifyWebhook(payload, "t=1,v1=deadbeef")).toThrow(
      /outside the allowed tolerance/,
    );

    const signed = simulator.signEvent(payload);
    const verified = simulator.verifyWebhook(payload, signed);
    expect(verified.id).toBe("evt_sim_invalid");

    const stripeOnlyApp = createApp({
      readiness: { postgres: async () => undefined, redis: async () => undefined },
      configureRawRoutes: (app) => {
        configureStripeWebhookRoute(
          app,
          {
            id: "stripe_test",
            createCheckout: async () => {
              throw new Error("unused");
            },
            retrieveCheckout: async () => {
              throw new Error("unused");
            },
            verifyWebhook: () => {
              throw new Error("unused");
            },
          },
          { process: async () => undefined },
        );
      },
    });
    await request(stripeOnlyApp)
      .post("/api/v1/simulator/sessions/cs_sim_x/scenarios")
      .send({ scenario: "succeed" })
      .expect(404);

    const simulatorApp = createApp({
      readiness: { postgres: async () => undefined, redis: async () => undefined },
      corsOrigins: ["http://localhost:4173"],
      configureRawRoutes: (app) =>
        configureSimulatorRoutes(app, {
          simulator,
          webhookService: { process: async () => undefined },
          database,
          rateLimiter: { consume: async () => undefined },
          allowedOrigins: new Set(["http://localhost:4173"]),
        }),
    });
    await request(simulatorApp)
      .post("/api/v1/webhooks/simulator")
      .set("flowledger-simulator-signature", "t=1,v1=nope")
      .set("Content-Type", "application/json")
      .send(payload)
      .expect(400);
    await request(simulatorApp)
      .post("/api/v1/simulator/sessions/cs_sim_x/scenarios")
      .send({ scenario: "succeed" })
      .expect(403);
  });

  it("handles concurrent checkout requests idempotently", async () => {
    const tenant = await createLinkTenant();
    const simulator = createSimulator();
    const repository = new DrizzlePaymentLinkRepository(database, simulator);
    const requestBody = {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    };
    const [first, second] = await Promise.all([
      repository.initiateCheckout(tenant.token, requestBody),
      repository.initiateCheckout(tenant.token, requestBody),
    ]);
    expect(first.outcome === "created" || first.outcome === "existing").toBe(true);
    expect(second.outcome === "created" || second.outcome === "existing").toBe(true);
    const payments = await pool.query<{ total: number }>(
      "select count(*)::int as total from payments where merchant_id = $1 and provider = 'local_simulator'",
      [tenant.merchantId],
    );
    expect(payments.rows[0]!.total).toBe(1);
  });
});

describe("simulator HTTP availability", () => {
  it("does not mount simulator mutation routes on a bare express app without configuration", async () => {
    const app = express();
    app.use(express.json());
    const response = await request(app)
      .post("/api/v1/simulator/sessions/cs_sim_missing/scenarios")
      .send({ scenario: "succeed" });
    expect(response.status).toBe(404);
  });
});
