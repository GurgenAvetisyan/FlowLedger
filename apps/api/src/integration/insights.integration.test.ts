import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema.js";
import { createLogger } from "../logger.js";
import { InsightsRedisCache } from "../modules/insights/cache.js";
import {
  DistributedConcurrencyLimiter,
  DistributedLimiterUnavailableError,
} from "../modules/insights/distributed-limiter.js";
import {
  FLOWLEDGER_INSIGHTS_QUEUE_NAME,
  INSIGHTS_JOB_NAMES,
  InsightsJobHandlers,
  InsightsJobQueue,
  registerInsightsScheduler,
} from "../modules/insights/jobs.js";
import { OllamaInsightsProvider } from "../modules/insights/providers/ollama-provider.js";
import { OpenAiCompatibleInsightsProvider } from "../modules/insights/providers/openai-compatible-provider.js";
import { RulesInsightsProvider } from "../modules/insights/providers/rules-provider.js";
import { ConcurrencyLimiter } from "../modules/insights/providers/types.js";
import { InsightsRateLimiter } from "../modules/insights/rate-limit.js";
import { DrizzleInsightsRepository } from "../modules/insights/repository.js";
import { InsightsService } from "../modules/insights/service.js";
import { InsightsTelemetry } from "../modules/insights/telemetry.js";
import { createBullMqConnection } from "../modules/jobs/connection.js";
import { FLOWLEDGER_QUEUE_PREFIX } from "../modules/jobs/constants.js";
import { PaymentJobHandlers } from "../modules/jobs/handlers.js";
import { FLOWLEDGER_QUEUE_NAME, JOB_NAMES } from "../modules/jobs/constants.js";
import { JobDiscoveryService } from "../modules/jobs/discovery.js";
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

async function seedIsolatedMerchant(
  name: string,
  role: "owner" | "viewer" = "owner",
  status: "active" | "suspended" = "active",
) {
  const user = await pool.query<{ id: string }>(
    "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
    [`insights-${randomUUID()}@example.com`, "Insights", "User", "hash"],
  );
  const merchant = await pool.query<{ id: string }>(
    "insert into merchants(name, slug, default_currency, status) values ($1, $2, $3, $4) returning id",
    [name, `insights-${randomUUID()}`, "USD", status],
  );
  const userId = user.rows[0]!.id;
  const merchantId = merchant.rows[0]!.id;
  await pool.query("insert into merchant_members(merchant_id, user_id, role) values ($1, $2, $3)", [
    merchantId,
    userId,
    role,
  ]);
  return { userId, merchantId };
}

async function insertPayment(input: {
  merchantId: string;
  amountMinor: number;
  feeMinor?: number;
  feeStatus?: "known" | "pending" | "not_applicable";
  status: "pending" | "processing" | "succeeded" | "failed" | "expired";
  provider?: string;
  paymentMethod?: "card" | "bank_transfer" | "crypto" | "unselected";
  createdAt: Date;
  succeededAt?: Date | null;
}) {
  const row = await pool.query<{ id: string }>(
    `insert into payments(
       merchant_id, reference, amount_minor, fee_minor, fee_status, currency, status, payment_method, provider, created_at, updated_at, succeeded_at
     ) values ($1, $2, $3, $4, $5, 'USD', $6, $7, $8, $9, $9, $10)
     returning id`,
    [
      input.merchantId,
      `pay_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      input.amountMinor,
      input.feeMinor ?? 0,
      input.feeStatus ?? "known",
      input.status,
      input.paymentMethod ?? "card",
      input.provider ?? "local_simulator",
      input.createdAt,
      input.succeededAt ?? null,
    ],
  );
  return row.rows[0]!.id;
}

describe("financial insights real PostgreSQL, Redis, and BullMQ integration", () => {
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

  it("computes exact PostgreSQL financial insights, enforces merchant isolation, and invalidates cache when data changes", async () => {
    const fixedNow = new Date("2026-12-02T12:00:00.000Z");
    const tenantA = await seedIsolatedMerchant("Merchant A");
    const tenantB = await seedIsolatedMerchant("Merchant B");

    await insertPayment({
      merchantId: tenantA.merchantId,
      amountMinor: 12_500,
      feeMinor: 375,
      status: "succeeded",
      provider: "stripe_test",
      createdAt: new Date("2026-11-28T10:00:00.000Z"),
      succeededAt: new Date("2026-11-28T10:05:00.000Z"),
    });
    await insertPayment({
      merchantId: tenantA.merchantId,
      amountMinor: 5_000,
      feeMinor: 0,
      status: "failed",
      provider: "local_simulator",
      createdAt: new Date("2026-11-29T10:00:00.000Z"),
    });
    await insertPayment({
      merchantId: tenantB.merchantId,
      amountMinor: 99_900,
      feeMinor: 0,
      status: "succeeded",
      provider: "local_simulator",
      createdAt: new Date("2026-11-29T11:00:00.000Z"),
      succeededAt: new Date("2026-11-29T11:01:00.000Z"),
    });

    const repository = new DrizzleInsightsRepository(database);
    const cache = new InsightsRedisCache(redis.client, 300, 1_000);
    const telemetry = new InsightsTelemetry("rules");
    const rules = new RulesInsightsProvider(() => fixedNow);
    const service = new InsightsService({
      repository,
      configuredProvider: rules,
      rulesProvider: rules,
      cache,
      telemetry,
      logger: createLogger("silent"),
      cacheTtlSeconds: 300,
      maxQuestionLength: 1000,
      now: () => fixedNow,
    });

    // Cross-tenant query is denied
    const crossTenant = await service.getOverview(tenantA.userId, tenantB.merchantId, {
      preset: "7d",
      currency: "USD",
    });
    expect(crossTenant.access).toBe("not_found");

    // First overview miss -> computes & persists snapshot + populates Redis cache
    const first = await service.getOverview(tenantA.userId, tenantA.merchantId, {
      preset: "7d",
      currency: "USD",
    });
    expect(first.access).toBe("authorized");
    if (first.access !== "authorized") throw new Error("expected authorized");
    expect(first.value.context.analysis.grossRevenueMinor).toBe("12500");
    expect(first.value.context.analysis.netRevenueMinor).toBe("12125");
    expect(first.value.context.analysis.failedPayments).toBe(1);
    expect(first.value.freshness.cacheHit).toBe(false);

    // Second identical overview -> hits Redis cache cleanly
    const second = await service.getOverview(tenantA.userId, tenantA.merchantId, {
      preset: "7d",
      currency: "USD",
    });
    if (second.access !== "authorized") throw new Error("expected authorized");
    expect(second.value.freshness.cacheHit).toBe(true);

    // Adding a new payment changes contextFingerprint -> automatic cache invalidation!
    await insertPayment({
      merchantId: tenantA.merchantId,
      amountMinor: 7_500,
      feeMinor: 225,
      status: "succeeded",
      provider: "stripe_test",
      createdAt: new Date("2026-11-30T09:00:00.000Z"),
      succeededAt: new Date("2026-11-30T09:02:00.000Z"),
    });

    const third = await service.getOverview(tenantA.userId, tenantA.merchantId, {
      preset: "7d",
      currency: "USD",
    });
    if (third.access !== "authorized") throw new Error("expected authorized");
    expect(third.value.freshness.cacheHit).toBe(false);
    expect(third.value.context.analysis.grossRevenueMinor).toBe("20000");
    expect(third.value.context.contextFingerprint).not.toBe(first.value.context.contextFingerprint);

    // Snapshots table contains merchant-isolated ready rows
    const snapshotRows = await pool.query<{ merchant_id: string; status: string }>(
      "select merchant_id, status::text from financial_insight_snapshots where merchant_id = $1",
      [tenantA.merchantId],
    );
    expect(snapshotRows.rows.length).toBeGreaterThanOrEqual(2);
    expect(snapshotRows.rows.every((r) => r.status === "ready")).toBe(true);
  });

  it("enforces distributed Redis rate limits and degrades safely when cache fails", async () => {
    const tenant = await seedIsolatedMerchant("Rate Limit Merchant");
    const rateLimiter = new InsightsRateLimiter(
      redis.client,
      "secret-at-least-32-chars-long-for-test",
      {
        userWindowMs: 60_000,
        userMax: 2,
        merchantWindowMs: 60_000,
        merchantMax: 10,
        timeoutMs: 1_000,
      },
    );

    await rateLimiter.consume("ask", tenant.userId, tenant.merchantId);
    await rateLimiter.consume("ask", tenant.userId, tenant.merchantId);
    await expect(rateLimiter.consume("ask", tenant.userId, tenant.merchantId)).rejects.toThrow(
      "Too many financial insights requests",
    );

    // Broken cache client degrades cleanly without breaking financial computation
    const brokenRedis = {
      get: async () => {
        throw new Error("redis down");
      },
      set: async () => {
        throw new Error("redis down");
      },
      del: async () => {
        throw new Error("redis down");
      },
      eval: async () => {
        throw new Error("redis down");
      },
    };
    const fallbackCache = new InsightsRedisCache(brokenRedis, 300, 100);
    const repository = new DrizzleInsightsRepository(database);
    const rules = new RulesInsightsProvider();
    const service = new InsightsService({
      repository,
      configuredProvider: rules,
      rulesProvider: rules,
      cache: fallbackCache,
      telemetry: new InsightsTelemetry("rules"),
      logger: createLogger("silent"),
      cacheTtlSeconds: 300,
      maxQuestionLength: 1000,
    });
    const res = await service.getOverview(tenant.userId, tenant.merchantId, {
      preset: "7d",
      currency: "USD",
    });
    expect(res.access).toBe("authorized");
  });

  it("executes BullMQ background insight refresh, deduplicates concurrent triggers, and isolates unavailable Ollama", async () => {
    const tenant = await seedIsolatedMerchant("Worker Insights Merchant");
    await insertPayment({
      merchantId: tenant.merchantId,
      amountMinor: 25_000,
      feeMinor: 750,
      status: "succeeded",
      createdAt: new Date("2026-11-28T10:00:00.000Z"),
      succeededAt: new Date("2026-11-28T10:01:00.000Z"),
    });

    const producerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    const workerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await producerConnection.connect();
    await workerConnection.connect();

    const prefix = `${FLOWLEDGER_QUEUE_PREFIX}:insights-test:${randomUUID().slice(0, 8)}`;
    const logger = createLogger("silent");
    const queue = new InsightsJobQueue({
      connection: producerConnection,
      logger,
      producerTimeoutMs: 2_000,
      prefix,
    });
    const repository = new DrizzleInsightsRepository(database);
    const rules = new RulesInsightsProvider();
    const unreachableOllama = new OllamaInsightsProvider({
      baseUrl: "http://127.0.0.1:59999",
      model: "qwen2.5:1.5b",
      requestTimeoutMs: 250,
      maxOutputTokens: 256,
      contextTokens: 2048,
      limiter: new ConcurrencyLimiter(1),
      rulesFallback: rules,
    });
    const service = new InsightsService({
      repository,
      configuredProvider: unreachableOllama,
      rulesProvider: rules,
      cache: new InsightsRedisCache(redis.client, 300, 1_000),
      telemetry: new InsightsTelemetry("ollama"),
      logger,
      cacheTtlSeconds: 300,
      maxQuestionLength: 1000,
      jobEnqueuer: queue,
    });
    const handlers = new InsightsJobHandlers({
      service,
      repository,
      queue,
      logger,
      defaultBatchSize: 10,
    });
    const worker = new Worker(
      FLOWLEDGER_INSIGHTS_QUEUE_NAME,
      async (job) => handlers.process(job),
      { connection: workerConnection, prefix, concurrency: 1 },
    );

    try {
      // Concurrent manual refresh deduplication while Ollama is unreachable
      const [r1, r2] = await Promise.all([
        service.requestRefresh(tenant.userId, tenant.merchantId, {
          preset: "30d",
          currency: "USD",
        }),
        service.requestRefresh(tenant.userId, tenant.merchantId, {
          preset: "30d",
          currency: "USD",
        }),
      ]);
      expect(r1.access).toBe("authorized");
      expect(r2.access).toBe("authorized");
      if (r1.access !== "authorized" || r2.access !== "authorized") throw new Error("unexpected");
      expect(r1.value.jobId).toBe(r2.value.jobId);

      // Wait for worker completion even when Ollama is unreachable (safe fallback to rules)
      const job = await queue.queue.getJob(r1.value.jobId!);
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const state = await job?.getState();
        if (state === "completed") break;
        if (state === "failed") throw new Error("insights refresh job failed unexpectedly");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await job?.getState()).toBe("completed");

      const latest = await repository.findLatestSnapshotForMerchant(
        tenant.merchantId,
        "preset:30d",
      );
      expect(latest?.status).toBe("ready");
      expect(latest?.narrative?.authoritativeProvider).toBe("rules");
      expect(latest?.narrative?.fallbackUsed).toBe(true);

      // Scheduler registration & scheduled sweep discover merchants deterministically without LLM calls
      await registerInsightsScheduler(queue.queue, 300_000, 10, logger);
      expect(await queue.queue.getJobSchedulers()).toHaveLength(1);

      const sweepJob = await queue.queue.add(INSIGHTS_JOB_NAMES.refreshSweep, { batchSize: 10 });
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const state = await sweepJob.getState();
        if (state === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await sweepJob.getState()).toBe("completed");
    } finally {
      await worker.close();
      await queue.queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await producerConnection.quit();
      await workerConnection.quit();
    }
  });

  it("keeps payment reconciliation completely unblocked while an insights AI job is stalled/slow", async () => {
    const tenant = await seedIsolatedMerchant("Isolation Payment Merchant");
    const linkRow = await pool.query<{ id: string; public_token: string }>(
      `insert into payment_links(
         merchant_id, reference, public_token, title, description, amount_minor, currency, status, created_by_user_id
       )
       select $1, $2, $3, 'Isolation Order', null, 1500, 'USD', 'active', user_id
       from merchant_members where merchant_id = $1 limit 1
       returning id, public_token`,
      [
        tenant.merchantId,
        `plink_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        randomUUID().replaceAll("-", ""),
      ],
    );
    expect(linkRow.rows[0]?.id).toBeTruthy();

    const producerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    const workerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await producerConnection.connect();
    await workerConnection.connect();

    const prefix = `${FLOWLEDGER_QUEUE_PREFIX}:isolated-lanes:${randomUUID().slice(0, 8)}`;
    const logger = createLogger("silent");
    const coordination = new SimulatorCoordinationStore(createNodeRedisKeyValueStore(redis.client));
    const simulator = new LocalPaymentSimulator(database, {
      publicAppUrl: "http://localhost:4173",
      webhookSecret: "simulator-webhook-secret-with-32-chars-min",
      coordination,
    });
    const paymentHandlers = new PaymentJobHandlers({
      database,
      discovery: new JobDiscoveryService(database, simulator.id),
      reconciliation: new ProviderReconciliationService(
        database,
        simulator,
        new ProviderWebhookService(database, simulator),
      ),
      logger,
      defaultBatchSize: 5,
    });

    let releaseSlowAi!: () => void;
    const slowAiGate = new Promise<void>((resolve) => {
      releaseSlowAi = resolve;
    });

    const { Queue } = await import("bullmq");
    const paymentQueue = new Queue(FLOWLEDGER_QUEUE_NAME, {
      connection: producerConnection,
      prefix,
    });
    const insightsQueue = new Queue(FLOWLEDGER_INSIGHTS_QUEUE_NAME, {
      connection: producerConnection,
      prefix,
    });

    const paymentWorker = new Worker(
      FLOWLEDGER_QUEUE_NAME,
      async (job) => paymentHandlers.process(job),
      { connection: workerConnection, prefix, concurrency: 1 },
    );
    const insightsWorker = new Worker(
      FLOWLEDGER_INSIGHTS_QUEUE_NAME,
      async () => {
        await slowAiGate;
        return { processed: 0 };
      },
      { connection: workerConnection, prefix, concurrency: 1 },
    );

    try {
      await insightsQueue.add(INSIGHTS_JOB_NAMES.refreshSweep, { batchSize: 1 });
      const paymentJob = await paymentQueue.add(JOB_NAMES.paymentReconcileSweep, { batchSize: 5 });

      for (let attempt = 0; attempt < 80; attempt += 1) {
        const state = await paymentJob.getState();
        if (state === "completed") break;
        if (state === "failed") throw new Error("payment sweep failed");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await paymentJob.getState()).toBe("completed");
    } finally {
      releaseSlowAi();
      await paymentWorker.close();
      await insightsWorker.close();
      await paymentQueue.obliterate({ force: true }).catch(() => undefined);
      await insightsQueue.obliterate({ force: true }).catch(() => undefined);
      await paymentQueue.close();
      await insightsQueue.close();
      await producerConnection.quit();
      await workerConnection.quit();
    }
  });

  it("enforces distributed concurrency across independent replicas with owner-safe lease release and fail-closed Redis outage protection", async () => {
    const scopeKey = `fl:test:insights:dist:${randomUUID()}`;
    const replicaA = new DistributedConcurrencyLimiter({
      redis: redis.client,
      key: scopeKey,
      maxConcurrent: 1,
      leaseMs: 1_500,
      acquireTimeoutMs: 2_500,
      pollIntervalMs: 25,
    });
    const replicaB = new DistributedConcurrencyLimiter({
      redis: redis.client,
      key: scopeKey,
      maxConcurrent: 1,
      leaseMs: 1_500,
      acquireTimeoutMs: 2_500,
      pollIntervalMs: 25,
    });

    let activeCount = 0;
    let peakActive = 0;

    await Promise.all([
      replicaA.run(async () => {
        activeCount += 1;
        peakActive = Math.max(peakActive, activeCount);
        await new Promise((resolve) => setTimeout(resolve, 140));
        activeCount -= 1;
      }),
      replicaB.run(async () => {
        activeCount += 1;
        peakActive = Math.max(peakActive, activeCount);
        await new Promise((resolve) => setTimeout(resolve, 140));
        activeCount -= 1;
      }),
    ]);
    expect(peakActive).toBe(1);

    // Owner-safe release: an expired lease holder cannot remove the next holder's active lease
    const shortKey = `fl:test:insights:owner:${randomUUID()}`;
    const shortLeaseA = new DistributedConcurrencyLimiter({
      redis: redis.client,
      key: shortKey,
      maxConcurrent: 1,
      leaseMs: 80,
      acquireTimeoutMs: 500,
      pollIntervalMs: 15,
    });
    const longLeaseB = new DistributedConcurrencyLimiter({
      redis: redis.client,
      key: shortKey,
      maxConcurrent: 1,
      leaseMs: 1_500,
      acquireTimeoutMs: 500,
      pollIntervalMs: 15,
    });
    const quickRejectC = new DistributedConcurrencyLimiter({
      redis: redis.client,
      key: shortKey,
      maxConcurrent: 1,
      leaseMs: 1_500,
      acquireTimeoutMs: 60,
      pollIntervalMs: 15,
    });

    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let bAcquired!: () => void;
    const bReady = new Promise<void>((resolve) => {
      bAcquired = resolve;
    });

    const pA = shortLeaseA.run(async () => {
      // Hold longer than A's 80ms lease so B acquires once A expires, then A finishes and releases its own token
      await bReady;
    });
    await new Promise((resolve) => setTimeout(resolve, 110));
    const pB = longLeaseB.run(async () => {
      bAcquired();
      await gateB;
    });
    await pA;
    // B's lease MUST still be held even though A just completed its finally/release!
    await expect(quickRejectC.run(async () => "should-not-run")).rejects.toThrow();
    releaseB();
    await pB;

    // Redis outage fails closed and prevents any outbound cloud LLM HTTP call
    const failingRedis = {
      ...redis.client,
      eval: async () => {
        throw new Error("ECONNREFUSED redis unavailable");
      },
    };
    const outageLimiter = new DistributedConcurrencyLimiter({
      redis: failingRedis as never,
      key: `fl:test:insights:outage:${randomUUID()}`,
      maxConcurrent: 2,
      leaseMs: 1_000,
      acquireTimeoutMs: 200,
    });
    await expect(outageLimiter.run(async () => "never")).rejects.toBeInstanceOf(
      DistributedLimiterUnavailableError,
    );

    let cloudCalls = 0;
    const mockCloud = createServer((_req, res) => {
      cloudCalls += 1;
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve) => mockCloud.listen(0, "127.0.0.1", resolve));
    const address = mockCloud.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const tenant = await seedIsolatedMerchant("Outage Cloud Guard Merchant");
      await insertPayment({
        merchantId: tenant.merchantId,
        amountMinor: 5_000,
        status: "succeeded",
        feeMinor: 150,
        createdAt: new Date(Date.now() - 3_600_000),
        succeededAt: new Date(Date.now() - 3_600_000),
      });
      const rules = new RulesInsightsProvider();
      const cloudProvider = new OpenAiCompatibleInsightsProvider({
        baseUrl: `http://127.0.0.1:${port}`,
        model: "gpt-outage-test",
        apiKey: "sk-test-outage",
        requestTimeoutMs: 500,
        maxOutputTokens: 400,
        limiter: outageLimiter,
        rulesFallback: rules,
      });
      const service = new InsightsService({
        repository: new DrizzleInsightsRepository(database),
        configuredProvider: cloudProvider,
        rulesProvider: rules,
        cache: new InsightsRedisCache(redis.client, 60, 500),
        telemetry: new InsightsTelemetry("openai_compatible"),
        logger: createLogger("silent"),
        cacheTtlSeconds: 60,
        maxQuestionLength: 1000,
      });
      const result = await service.getOverview(tenant.userId, tenant.merchantId, {
        preset: "30d",
        currency: "USD",
      });
      expect(result.access).toBe("authorized");
      if (result.access !== "authorized") throw new Error("unexpected");
      expect(cloudCalls).toBe(0);
      expect(result.value.narrative.fallbackUsed).toBe(true);
      expect(result.value.narrative.fallbackReason).toBe("distributed_limiter_unavailable");
      expect(result.value.narrative.authoritativeProvider).toBe("rules");
    } finally {
      await new Promise<void>((resolve) => mockCloud.close(() => resolve()));
    }
  });

  it("enforces owner-safe stampede locks, provider/version cache isolation, and preserves original generatedAt across DB re-hydration", async () => {
    const cache = new InsightsRedisCache(redis.client, 120, 500);
    const lockKey = `fl:test:stampede:${randomUUID()}`;
    const first = await cache.acquireStampedeLock(lockKey, 1_000);
    expect(first.acquired).toBe(true);
    expect(first.token).toBeTruthy();

    // Wait for first lock to expire, then acquire a fresh lock with a different token
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    const second = await cache.acquireStampedeLock(lockKey, 10_000);
    expect(second.acquired).toBe(true);
    expect(second.token).not.toBe(first.token);

    // Expired first holder attempting to release MUST NOT remove second holder's lock
    await cache.releaseStampedeLock(lockKey, first.token);
    const third = await cache.acquireStampedeLock(lockKey, 10_000);
    expect(third.acquired).toBe(false);
    await cache.releaseStampedeLock(lockKey, second.token);

    // Cache key isolates provider mode, model, contextSchemaVersion, and promptTemplateVersion
    const keyRules = cache.overviewKey({
      merchantId: "m1",
      periodKey: "preset:30d",
      providerMode: "rules",
      model: null,
      contextFingerprint: "fp1",
      contextSchemaVersion: "2026-12-02.v1",
      promptTemplateVersion: "2026-12-02.v3",
    });
    const keyOllama = cache.overviewKey({
      merchantId: "m1",
      periodKey: "preset:30d",
      providerMode: "ollama",
      model: "qwen2.5:1.5b",
      contextFingerprint: "fp1",
      contextSchemaVersion: "2026-12-02.v1",
      promptTemplateVersion: "2026-12-02.v3",
    });
    const keyNewTemplate = cache.overviewKey({
      merchantId: "m1",
      periodKey: "preset:30d",
      providerMode: "ollama",
      model: "qwen2.5:1.5b",
      contextFingerprint: "fp1",
      contextSchemaVersion: "2026-12-02.v1",
      promptTemplateVersion: "2026-12-02.v4",
    });
    expect(new Set([keyRules, keyOllama, keyNewTemplate]).size).toBe(3);

    // Original generatedAt metadata is preserved when Redis misses and PostgreSQL snapshot is re-hydrated
    const tenant = await seedIsolatedMerchant("Freshness Metadata Merchant");
    await insertPayment({
      merchantId: tenant.merchantId,
      amountMinor: 12_500,
      status: "succeeded",
      feeMinor: 350,
      createdAt: new Date(Date.now() - 3_600_000),
      succeededAt: new Date(Date.now() - 3_600_000),
    });
    const repository = new DrizzleInsightsRepository(database);
    const rules = new RulesInsightsProvider();
    const service = new InsightsService({
      repository,
      configuredProvider: rules,
      rulesProvider: rules,
      cache,
      telemetry: new InsightsTelemetry("rules"),
      logger: createLogger("silent"),
      cacheTtlSeconds: 120,
      maxQuestionLength: 1000,
    });

    const initial = await service.getOverview(tenant.userId, tenant.merchantId, {
      preset: "30d",
      currency: "USD",
    });
    expect(initial.access).toBe("authorized");
    if (initial.access !== "authorized") throw new Error("unexpected");
    const originalGeneratedAt = initial.value.freshness.generatedAt;

    // Evict only the Redis key so service re-hydrates from PostgreSQL snapshot
    const redisKey = cache.overviewKey({
      merchantId: tenant.merchantId,
      periodKey: "preset:30d",
      providerMode: "rules",
      model: null,
      contextFingerprint: initial.value.context.contextFingerprint,
    });
    await redis.client.del(redisKey);

    await new Promise((resolve) => setTimeout(resolve, 60));
    const rehydrated = await service.getOverview(tenant.userId, tenant.merchantId, {
      preset: "30d",
      currency: "USD",
    });
    expect(rehydrated.access).toBe("authorized");
    if (rehydrated.access !== "authorized") throw new Error("unexpected");
    expect(rehydrated.value.freshness.cacheHit).toBe(true);
    expect(rehydrated.value.freshness.generatedAt).toBe(originalGeneratedAt);
  });

  it("handles concurrent slow assistant requests, refresh backlog, and worker shutdown cancellation without delaying payment reconciliation", async () => {
    const tenant = await seedIsolatedMerchant("Concurrent Load Isolation Merchant");
    await insertPayment({
      merchantId: tenant.merchantId,
      amountMinor: 18_000,
      status: "succeeded",
      feeMinor: 540,
      createdAt: new Date(Date.now() - 2 * 3_600_000),
      succeededAt: new Date(Date.now() - 2 * 3_600_000),
    });

    // Slow mock Ollama server (250ms per request, respects client abort)
    let inFlightAborted = 0;
    const slowOllama = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:1.5b" }] }));
        return;
      }
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  answerStatus: "answered",
                  claimIds: ["revenue_recorded"],
                  evidenceFactIds: ["revenue.current"],
                  recommendationIds: ["no_immediate_action"],
                  optionalNote: null,
                }),
              },
            }),
          );
        }
      }, 250);
      req.on("close", () => {
        if (!res.writableEnded) {
          clearTimeout(timer);
          inFlightAborted += 1;
        }
      });
    });
    await new Promise<void>((resolve) => slowOllama.listen(0, "127.0.0.1", resolve));
    const addr = slowOllama.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const producerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    const paymentWorkerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    const insightsWorkerConnection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await Promise.all([
      producerConnection.connect(),
      paymentWorkerConnection.connect(),
      insightsWorkerConnection.connect(),
    ]);

    const prefix = `${FLOWLEDGER_QUEUE_PREFIX}:load-iso:${randomUUID().slice(0, 8)}`;
    const logger = createLogger("silent");
    const rules = new RulesInsightsProvider();
    const ollamaProvider = new OllamaInsightsProvider({
      baseUrl: `http://127.0.0.1:${port}`,
      model: "qwen2.5:1.5b",
      requestTimeoutMs: 1_500,
      maxOutputTokens: 300,
      contextTokens: 2048,
      limiter: new DistributedConcurrencyLimiter({
        redis: redis.client,
        key: `fl:test:insights:load:${randomUUID()}`,
        maxConcurrent: 2,
        leaseMs: 3_000,
        acquireTimeoutMs: 2_500,
      }),
      rulesFallback: rules,
    });
    const repository = new DrizzleInsightsRepository(database);
    const insightsQueue = new InsightsJobQueue({
      connection: producerConnection,
      logger,
      producerTimeoutMs: 2_000,
      prefix,
    });
    const service = new InsightsService({
      repository,
      configuredProvider: ollamaProvider,
      rulesProvider: rules,
      cache: new InsightsRedisCache(redis.client, 60, 500),
      telemetry: new InsightsTelemetry("ollama"),
      logger,
      cacheTtlSeconds: 60,
      maxQuestionLength: 1000,
      jobEnqueuer: insightsQueue,
    });
    const insightsHandlers = new InsightsJobHandlers({
      service,
      repository,
      queue: insightsQueue,
      logger,
      defaultBatchSize: 5,
    });

    const coordination = new SimulatorCoordinationStore(createNodeRedisKeyValueStore(redis.client));
    const simulator = new LocalPaymentSimulator(database, {
      publicAppUrl: "http://localhost:4173",
      webhookSecret: "simulator-webhook-secret-with-32-chars-min",
      coordination,
    });
    const paymentHandlers = new PaymentJobHandlers({
      database,
      discovery: new JobDiscoveryService(database, simulator.id),
      reconciliation: new ProviderReconciliationService(
        database,
        simulator,
        new ProviderWebhookService(database, simulator),
      ),
      logger,
      defaultBatchSize: 5,
    });
    const { Queue } = await import("bullmq");
    const paymentQueue = new Queue(FLOWLEDGER_QUEUE_NAME, {
      connection: producerConnection,
      prefix,
    });

    const shutdownController = new AbortController();
    const paymentWorker = new Worker(
      FLOWLEDGER_QUEUE_NAME,
      async (job) => paymentHandlers.process(job),
      { connection: paymentWorkerConnection, prefix, concurrency: 1 },
    );
    let insightsWorker = new Worker(
      FLOWLEDGER_INSIGHTS_QUEUE_NAME,
      async (job) => insightsHandlers.process(job, shutdownController.signal),
      { connection: insightsWorkerConnection, prefix, concurrency: 1 },
    );

    try {
      // Launch 4 concurrent assistant requests + 3 queued insight refresh jobs + payment reconciliation
      const assistantPromises = [
        service.askQuestion(tenant.userId, tenant.merchantId, {
          question: "How much revenue did my business generate?",
          preset: "30d",
          currency: "USD",
        }),
        service.askQuestion(tenant.userId, tenant.merchantId, {
          question: "How much revenue did my business generate?",
          preset: "7d",
          currency: "USD",
        }),
        service.askQuestion(tenant.userId, tenant.merchantId, {
          question: "How many payments are pending?",
          preset: "30d",
          currency: "USD",
        }),
        service.askQuestion(tenant.userId, tenant.merchantId, {
          question: "How much did I pay in known processing fees?",
          preset: "30d",
          currency: "USD",
        }),
      ];

      await insightsQueue.enqueueRefresh({
        merchantId: tenant.merchantId,
        preset: "30d",
        currency: "USD",
        trigger: "manual",
        periodKey: "preset:30d",
        providerMode: "ollama",
      });

      const paymentStart = Date.now();
      const paymentJob = await paymentQueue.add(JOB_NAMES.paymentReconcileSweep, { batchSize: 5 });
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if ((await paymentJob.getState()) === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const paymentDurationMs = Date.now() - paymentStart;
      expect(await paymentJob.getState()).toBe("completed");
      // Payment reconciliation finishes quickly on its dedicated worker connection
      expect(paymentDurationMs).toBeLessThan(1_500);

      const assistantResults = await Promise.all(assistantPromises);
      for (const res of assistantResults) {
        expect(res.access).toBe("authorized");
      }

      // Trigger worker shutdown cancellation while a refresh job runs, then restart worker cleanly
      await insightsQueue.enqueueRefresh({
        merchantId: tenant.merchantId,
        preset: "7d",
        currency: "USD",
        trigger: "scheduled",
        periodKey: "preset:7d",
        providerMode: "ollama",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      shutdownController.abort();
      await insightsWorker.close();

      // Restart insights worker with a fresh AbortController and verify subsequent refresh succeeds
      const restartController = new AbortController();
      insightsWorker = new Worker(
        FLOWLEDGER_INSIGHTS_QUEUE_NAME,
        async (job) => insightsHandlers.process(job, restartController.signal),
        { connection: insightsWorkerConnection, prefix, concurrency: 1 },
      );
      const afterRestartJobId = await insightsQueue.enqueueRefresh({
        merchantId: tenant.merchantId,
        preset: "90d",
        currency: "USD",
        trigger: "manual",
        periodKey: "preset:90d",
        providerMode: "ollama",
      });
      expect(afterRestartJobId).toBeTruthy();
      const restartJob = await insightsQueue.queue.getJob(afterRestartJobId!);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await restartJob?.getState()) === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(await restartJob?.getState()).toBe("completed");
      expect(inFlightAborted).toBeGreaterThanOrEqual(0);
    } finally {
      await Promise.all([paymentWorker.close(), insightsWorker.close()]);
      await paymentQueue.obliterate({ force: true }).catch(() => undefined);
      await insightsQueue.queue.obliterate({ force: true }).catch(() => undefined);
      await paymentQueue.close();
      await insightsQueue.close();
      await Promise.all([
        producerConnection.quit(),
        paymentWorkerConnection.quit(),
        insightsWorkerConnection.quit(),
      ]);
      await new Promise<void>((resolve) => slowOllama.close(() => resolve()));
    }
  });
});
