import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema.js";
import { createLogger } from "../logger.js";
import {
  checkoutRequestFingerprint,
  DrizzlePaymentLinkRepository,
} from "../modules/payment-links/repository.js";
import { createBullMqConnection } from "../modules/jobs/connection.js";
import {
  FLOWLEDGER_QUEUE_NAME,
  FLOWLEDGER_QUEUE_PREFIX,
  JOB_NAMES,
} from "../modules/jobs/constants.js";
import { JobDiscoveryService } from "../modules/jobs/discovery.js";
import { PermanentJobError } from "../modules/jobs/errors.js";
import { PaymentJobHandlers } from "../modules/jobs/handlers.js";
import {
  createOpsQueue,
  getQueueCounts,
  listFailedJobs,
  retryFailedJob,
} from "../modules/jobs/ops.js";
import { parseJobPayload } from "../modules/jobs/payloads.js";
import { registerJobSchedulers } from "../modules/jobs/schedules.js";
import { ProviderReconciliationService } from "../modules/payment-providers/reconciliation-service.js";
import {
  createNodeRedisKeyValueStore,
  SimulatorCoordinationStore,
} from "../modules/payment-providers/simulator/coordination.js";
import { LocalPaymentSimulator } from "../modules/payment-providers/simulator/provider.js";
import { ProviderWebhookService } from "../modules/payment-providers/webhook-service.js";
import { createRedis } from "../redis/client.js";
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
const QUEUE_PREFIX = `${FLOWLEDGER_QUEUE_PREFIX}:test:${randomUUID().slice(0, 8)}`;

async function createLinkTenant() {
  const user = await pool.query<{ id: string }>(
    "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
    [`jobs-${randomUUID()}@example.com`, "Jobs", "Tester", "hash"],
  );
  const merchant = await pool.query<{ id: string }>(
    "insert into merchants(name, slug, default_currency, status) values ($1, $2, $3, $4) returning id",
    ["Jobs Store", `jobs-store-${randomUUID()}`, "USD", "active"],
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
      "Jobs Invoice",
      null,
      2500,
      userId,
    ],
  );
  return { merchantId, token: link.rows[0]!.public_token };
}

function createHandlers() {
  const simulator = new LocalPaymentSimulator(database, {
    publicAppUrl: PUBLIC_APP_URL,
    webhookSecret: WEBHOOK_SECRET,
    coordination,
  });
  const webhooks = new ProviderWebhookService(database, simulator);
  const reconciliation = new ProviderReconciliationService(database, simulator, webhooks);
  const discovery = new JobDiscoveryService(database, simulator.id);
  return {
    simulator,
    repository: new DrizzlePaymentLinkRepository(database, simulator),
    handlers: new PaymentJobHandlers({
      database,
      discovery,
      reconciliation,
      logger: createLogger("silent"),
      defaultBatchSize: 10,
    }),
  };
}

describe("background jobs real infrastructure", () => {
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

  it("validates payloads and rejects unknown jobs permanently", () => {
    expect(() => parseJobPayload("not.a.job", {})).toThrow(/Unsupported job type/);
    expect(new PermanentJobError("bad")).toBeInstanceOf(Error);
  });

  it("registers schedulers idempotently under an isolated queue prefix", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    await connection.connect();
    const queue = new Queue(FLOWLEDGER_QUEUE_NAME, {
      connection,
      prefix: QUEUE_PREFIX,
    });
    try {
      const schedule = {
        reconcileSweepEveryMs: 60_000,
        checkoutExpireEveryMs: 60_000,
        feeSyncEveryMs: 300_000,
        batchSize: 10,
      };
      await registerJobSchedulers(queue, schedule, createLogger("silent"));
      await registerJobSchedulers(queue, schedule, createLogger("silent"));
      const schedulers = await queue.getJobSchedulers();
      expect(schedulers).toHaveLength(3);
      const counts = await getQueueCounts(queue);
      expect(counts.failed ?? 0).toBeGreaterThanOrEqual(0);
    } finally {
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await connection.quit();
    }
  });

  it("reconciles recoverable simulator payments idempotently", async () => {
    const { simulator, repository, handlers } = createHandlers();
    const tenant = await createLinkTenant();
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    expect(created.outcome).toBe("created");
    if (created.outcome !== "created") throw new Error("expected created checkout");
    const providerSessionId = new URL(created.value.redirectUrl!).pathname.split("/").at(-1)!;
    await simulator.applyScenario(providerSessionId, "succeed");

    const checkout = await pool.query<{ id: string; payment_id: string }>(
      "select id, payment_id from checkout_sessions where merchant_id = $1",
      [tenant.merchantId],
    );
    const checkoutSessionId = checkout.rows[0]!.id;

    await handlers.process({
      id: "1",
      name: JOB_NAMES.paymentReconcile,
      data: { checkoutSessionId },
      attemptsMade: 0,
    } as never);
    await handlers.process({
      id: "2",
      name: JOB_NAMES.paymentReconcile,
      data: { checkoutSessionId },
      attemptsMade: 0,
    } as never);

    const payment = await pool.query<{ status: string; fee_status: string; event_count: string }>(
      `select p.status, p.fee_status, count(e.id)::text as event_count
       from payments p
       left join payment_events e on e.payment_id = p.id
       where p.id = $1
       group by p.status, p.fee_status`,
      [checkout.rows[0]!.payment_id],
    );
    expect(payment.rows[0]).toEqual(
      expect.objectContaining({
        status: "succeeded",
        fee_status: "known",
      }),
    );
    expect(Number(payment.rows[0]!.event_count)).toBeLessThanOrEqual(2);
  });

  it("marks expired checkout sessions without inventing a paid outcome", async () => {
    const { repository, handlers } = createHandlers();
    const tenant = await createLinkTenant();
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error("expected created checkout");

    const checkout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;

    await pool.query(
      `update checkout_sessions
       set created_at = now() - interval '2 minutes',
           expires_at = now() - interval '1 minute'
       where id = $1`,
      [checkout.id],
    );

    await handlers.process({
      id: "expire-1",
      name: JOB_NAMES.checkoutExpire,
      data: { batchSize: 25 },
      attemptsMade: 0,
    } as never);

    const [checkoutRow] = await database
      .select({
        status: schema.checkoutSessions.status,
      })
      .from(schema.checkoutSessions)
      .where(eq(schema.checkoutSessions.id, checkout.id))
      .limit(1);
    expect(checkoutRow?.status).toBe("expired");

    const payment = await pool.query<{ status: string }>(
      "select status from payments where id = $1",
      [checkout.payment_id],
    );
    // Provider-backed unresolved payments stay open after local checkout expiry.
    expect(payment.rows[0]?.status).toBe("pending");
  });

  it("expires local checkout access without closing successful or provider-backed payments", async () => {
    const { simulator, repository, handlers } = createHandlers();
    const tenant = await createLinkTenant();

    const succeeded = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (succeeded.outcome !== "created") throw new Error("expected created checkout");
    const succeededProviderSessionId = new URL(succeeded.value.redirectUrl!).pathname
      .split("/")
      .at(-1)!;
    await simulator.applyScenario(succeededProviderSessionId, "succeed");
    const succeededCheckout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;
    await handlers.process({
      id: "expire-succeed-reconcile",
      name: JOB_NAMES.paymentReconcile,
      data: { checkoutSessionId: succeededCheckout.id },
      attemptsMade: 0,
    } as never);

    const open = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (open.outcome !== "created") throw new Error("expected created checkout");
    const openCheckout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;

    const localOnly = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (localOnly.outcome !== "created") throw new Error("expected created checkout");
    const localCheckout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;
    await pool.query(
      `update payment_provider_sessions
       set status = 'failed',
           provider_session_id = null,
           checkout_url = null,
           provider_expires_at = null
       where checkout_session_id = $1`,
      [localCheckout.id],
    );

    await pool.query(
      `update checkout_sessions
       set created_at = now() - interval '2 minutes',
           expires_at = now() - interval '1 minute'
       where id = any($1::uuid[])`,
      [[succeededCheckout.id, openCheckout.id, localCheckout.id]],
    );

    await handlers.process({
      id: "expire-matrix",
      name: JOB_NAMES.checkoutExpire,
      data: { batchSize: 25 },
      attemptsMade: 0,
    } as never);

    const statuses = await pool.query<{
      id: string;
      payment_status: string;
      checkout_status: string;
    }>(
      `select c.id, p.status as payment_status, c.status as checkout_status
       from checkout_sessions c
       join payments p on p.id = c.payment_id
       where c.id = any($1::uuid[])
       order by c.created_at`,
      [[succeededCheckout.id, openCheckout.id, localCheckout.id]],
    );
    const byId = new Map(statuses.rows.map((row) => [row.id, row]));
    expect(byId.get(succeededCheckout.id)).toEqual(
      expect.objectContaining({ checkout_status: "expired", payment_status: "succeeded" }),
    );
    expect(byId.get(openCheckout.id)).toEqual(
      expect.objectContaining({ checkout_status: "expired", payment_status: "pending" }),
    );
    expect(byId.get(localCheckout.id)).toEqual(
      expect.objectContaining({ checkout_status: "expired", payment_status: "expired" }),
    );
  });

  it("recovers durable payments after isolated queue-state loss", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    await connection.connect();
    const workerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await workerConnection.connect();
    const prefix = `${QUEUE_PREFIX}:loss`;
    const queue = new Queue(FLOWLEDGER_QUEUE_NAME, { connection, prefix });
    const { simulator, repository, handlers } = createHandlers();
    const tenant = await createLinkTenant();
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error("expected created checkout");
    const providerSessionId = new URL(created.value.redirectUrl!).pathname.split("/").at(-1)!;
    await simulator.applyScenario(providerSessionId, "succeed");
    const checkout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;

    const schedule = {
      reconcileSweepEveryMs: 60_000,
      checkoutExpireEveryMs: 60_000,
      feeSyncEveryMs: 300_000,
      batchSize: 10,
    };
    await registerJobSchedulers(queue, schedule, createLogger("silent"));
    await queue.obliterate({ force: true });
    expect(await queue.getJobSchedulers()).toHaveLength(0);

    await registerJobSchedulers(queue, schedule, createLogger("silent"));
    expect(await queue.getJobSchedulers()).toHaveLength(3);

    const { Worker } = await import("bullmq");
    const worker = new Worker(FLOWLEDGER_QUEUE_NAME, async (job) => handlers.process(job), {
      connection: workerConnection,
      prefix,
      concurrency: 1,
    });
    try {
      const job = await queue.add(JOB_NAMES.paymentReconcileSweep, { batchSize: 25 });
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const state = await job.getState();
        if (state === "completed") break;
        if (state === "failed") throw new Error("sweep failed after queue loss recovery");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await job.getState()).toBe("completed");

      const payment = await pool.query<{ status: string; fee_status: string }>(
        "select status, fee_status from payments where id = $1",
        [checkout.payment_id],
      );
      expect(payment.rows[0]).toEqual({ status: "succeeded", fee_status: "known" });
    } finally {
      await worker.close();
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await connection.quit();
      await workerConnection.quit();
    }
  });

  it("keeps concurrent workers from duplicating payment outcomes", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    await connection.connect();
    const workerConnectionA = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    const workerConnectionB = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await workerConnectionA.connect();
    await workerConnectionB.connect();
    const prefix = `${QUEUE_PREFIX}:concurrent`;
    const queue = new Queue(FLOWLEDGER_QUEUE_NAME, { connection, prefix });
    const { simulator, repository, handlers } = createHandlers();
    const tenant = await createLinkTenant();
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error("expected created checkout");
    const providerSessionId = new URL(created.value.redirectUrl!).pathname.split("/").at(-1)!;
    await simulator.applyScenario(providerSessionId, "succeed");
    const checkout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;

    const { Worker } = await import("bullmq");
    const workerA = new Worker(FLOWLEDGER_QUEUE_NAME, async (job) => handlers.process(job), {
      connection: workerConnectionA,
      prefix,
      concurrency: 2,
    });
    const workerB = new Worker(FLOWLEDGER_QUEUE_NAME, async (job) => handlers.process(job), {
      connection: workerConnectionB,
      prefix,
      concurrency: 2,
    });
    try {
      const jobs = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          queue.add(
            JOB_NAMES.paymentReconcile,
            { checkoutSessionId: checkout.id },
            { jobId: `concurrent-reconcile-${index}` },
          ),
        ),
      );
      for (const job of jobs) {
        for (let attempt = 0; attempt < 80; attempt += 1) {
          const state = await job.getState();
          if (state === "completed") break;
          if (state === "failed") throw new Error(`concurrent job failed: ${job.id}`);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(await job.getState()).toBe("completed");
      }

      const payment = await pool.query<{
        status: string;
        fee_minor: string;
        fee_status: string;
        event_count: string;
      }>(
        `select p.status, p.fee_minor::text, p.fee_status, count(e.id)::text as event_count
         from payments p
         left join payment_events e on e.payment_id = p.id
         where p.id = $1
         group by p.status, p.fee_minor, p.fee_status`,
        [checkout.payment_id],
      );
      expect(payment.rows[0]?.status).toBe("succeeded");
      expect(payment.rows[0]?.fee_status).toBe("known");
      expect(Number(payment.rows[0]?.fee_minor)).toBeGreaterThanOrEqual(0);
      expect(Number(payment.rows[0]?.event_count)).toBeLessThanOrEqual(2);
    } finally {
      await workerA.close();
      await workerB.close();
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await connection.quit();
      await workerConnectionA.quit();
      await workerConnectionB.quit();
    }
  });

  it("leaves payments open when retries are exhausted and keeps failed jobs inspectable", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    await connection.connect();
    const workerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await workerConnection.connect();
    const prefix = `${QUEUE_PREFIX}:retry`;
    const queue = createOpsQueue({ connection, prefix });
    const { repository } = createHandlers();
    const tenant = await createLinkTenant();
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error("expected created checkout");
    const checkout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;

    const { Worker } = await import("bullmq");
    const worker = new Worker(
      FLOWLEDGER_QUEUE_NAME,
      async () => {
        throw new Error("forced exhaustion");
      },
      { connection: workerConnection, prefix, concurrency: 1 },
    );
    try {
      const job = await queue.add(
        JOB_NAMES.paymentReconcile,
        { checkoutSessionId: checkout.id },
        { attempts: 2, backoff: { type: "fixed", delay: 10 }, removeOnFail: 50 },
      );
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const state = await job.getState();
        if (state === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await job.getState()).toBe("failed");
      const failed = await listFailedJobs(queue);
      expect(failed.some((entry) => entry.id === job.id)).toBe(true);

      const payment = await pool.query<{ status: string }>(
        "select status from payments where id = $1",
        [checkout.payment_id],
      );
      expect(payment.rows[0]?.status).toBe("pending");
    } finally {
      await worker.close();
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await connection.quit();
      await workerConnection.quit();
    }
  });

  it("completes an in-flight job across graceful worker shutdown", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    await connection.connect();
    const workerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await workerConnection.connect();
    const prefix = `${QUEUE_PREFIX}:shutdown`;
    const queue = new Queue(FLOWLEDGER_QUEUE_NAME, { connection, prefix });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const { Worker } = await import("bullmq");
    const worker = new Worker(
      FLOWLEDGER_QUEUE_NAME,
      async () => {
        started = true;
        await gate;
        return { ok: true };
      },
      { connection: workerConnection, prefix, concurrency: 1, lockDuration: 30_000 },
    );
    try {
      const job = await queue.add(JOB_NAMES.paymentReconcileSweep, { batchSize: 1 });
      for (let attempt = 0; attempt < 80 && !started; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(started).toBe(true);
      const closing = worker.close();
      release?.();
      await closing;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const state = await job.getState();
        if (state === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await job.getState()).toBe("completed");
    } finally {
      release?.();
      await worker.close().catch(() => undefined);
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await connection.quit();
      await workerConnection.quit();
    }
  });

  it("restores recurring schedulers after isolated queue-state loss", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    await connection.connect();
    const prefix = `${QUEUE_PREFIX}:schedulers`;
    const queue = new Queue(FLOWLEDGER_QUEUE_NAME, { connection, prefix });
    const schedule = {
      reconcileSweepEveryMs: 60_000,
      checkoutExpireEveryMs: 60_000,
      feeSyncEveryMs: 300_000,
      batchSize: 5,
    };
    try {
      await registerJobSchedulers(queue, schedule, createLogger("silent"));
      expect(await queue.getJobSchedulers()).toHaveLength(3);
      await queue.obliterate({ force: true });
      expect(await queue.getJobSchedulers()).toHaveLength(0);
      await registerJobSchedulers(queue, schedule, createLogger("silent"));
      const restored = await queue.getJobSchedulers();
      expect(restored).toHaveLength(3);
      expect(restored.map((entry) => entry.name).sort()).toEqual(
        [
          JOB_NAMES.checkoutExpire,
          JOB_NAMES.paymentFeeSync,
          JOB_NAMES.paymentReconcileSweep,
        ].sort(),
      );
    } finally {
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await connection.quit();
    }
  });

  it("rotates sweep candidates so unresolved work cannot starve newer operations", async () => {
    const { repository, handlers } = createHandlers();
    const tenant = await createLinkTenant();

    const olderCreated = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (olderCreated.outcome !== "created") throw new Error("expected created checkout");
    const newerCreated = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (newerCreated.outcome !== "created") throw new Error("expected created checkout");

    const checkouts = await pool.query<{ id: string; created_at: string }>(
      `select id, created_at::text
       from checkout_sessions
       where merchant_id = $1
       order by created_at asc`,
      [tenant.merchantId],
    );
    const olderId = checkouts.rows[0]!.id;
    const newerId = checkouts.rows[1]!.id;

    // Isolate ordering from leftover recoverable rows created by earlier cases.
    await pool.query("update payment_provider_sessions set updated_at = now()");
    await pool.query(
      `update payment_provider_sessions
       set status = 'reconciliation_required',
           updated_at = now() - interval '1 hour'
       where checkout_session_id = $1`,
      [olderId],
    );
    await pool.query(
      `update payment_provider_sessions
       set status = 'reconciliation_required',
           updated_at = now() - interval '10 minutes'
       where checkout_session_id = $1`,
      [newerId],
    );

    const discovery = new JobDiscoveryService(database, "local_simulator");
    const before = await discovery.listRecoverableCheckoutSessionIds(1);
    expect(before).toEqual([olderId]);

    await handlers.process({
      id: "fairness-sweep",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 1 },
      attemptsMade: 0,
    } as never);

    const after = await discovery.listRecoverableCheckoutSessionIds(1);
    expect(after).toEqual([newerId]);
  });

  it("inspects and retries an explicitly selected failed job", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    await connection.connect();
    const workerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await workerConnection.connect();
    const prefix = `${QUEUE_PREFIX}:ops`;
    const queue = createOpsQueue({ connection, prefix });
    const { Worker } = await import("bullmq");
    const worker = new Worker(
      FLOWLEDGER_QUEUE_NAME,
      async () => {
        throw new Error("forced transient failure");
      },
      {
        connection: workerConnection,
        prefix,
        concurrency: 1,
      },
    );
    try {
      const job = await queue.add(
        JOB_NAMES.paymentReconcileSweep,
        { batchSize: 1 },
        { attempts: 1, removeOnFail: 20 },
      );
      await new Promise<void>((resolve, reject) => {
        const onFailed = (failedJob: { id?: string } | undefined) => {
          if (failedJob?.id === job.id) {
            worker.off("failed", onFailed);
            worker.off("error", onError);
            resolve();
          }
        };
        const onError = (error: Error) => {
          worker.off("failed", onFailed);
          worker.off("error", onError);
          reject(error);
        };
        worker.on("failed", onFailed);
        worker.on("error", onError);
      });
      const failed = await listFailedJobs(queue);
      expect(failed.some((entry) => entry.id === job.id)).toBe(true);
      await retryFailedJob(queue, job.id!);
      const counts = await getQueueCounts(queue);
      expect((counts.waiting ?? 0) + (counts.delayed ?? 0) + (counts.active ?? 0)).toBeGreaterThan(
        0,
      );
    } finally {
      await worker.close();
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await connection.quit();
      await workerConnection.quit();
    }
  });

  it("reconciles simulator payments even after earlier unpaid sweeps", async () => {
    const { simulator, repository, handlers } = createHandlers();
    const tenant = await createLinkTenant();
    const created = await repository.initiateCheckout(tenant.token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error("expected created checkout");
    const providerSessionId = new URL(created.value.redirectUrl!).pathname.split("/").at(-1)!;
    const checkout = (
      await pool.query<{ id: string; payment_id: string }>(
        "select id, payment_id from checkout_sessions where merchant_id = $1 order by created_at desc limit 1",
        [tenant.merchantId],
      )
    ).rows[0]!;

    // Reconcile while session is still open/unpaid.
    await handlers.process({
      id: "unpaid-first",
      name: JOB_NAMES.paymentReconcile,
      data: { checkoutSessionId: checkout.id },
      attemptsMade: 0,
    } as never);

    await simulator.applyScenario(providerSessionId, "succeed");

    // Subsequent reconciliation must transition the pending payment to succeeded.
    await handlers.process({
      id: "paid-second",
      name: JOB_NAMES.paymentReconcile,
      data: { checkoutSessionId: checkout.id },
      attemptsMade: 0,
    } as never);

    const payment = await pool.query<{ status: string }>(
      "select status from payments where id = $1",
      [checkout.payment_id],
    );
    expect(payment.rows[0]?.status).toBe("succeeded");
  });
});
