import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Queue, Worker } from "bullmq";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Contract, ContractFactory, JsonRpcProvider, Wallet, toBeHex } from "ethers";
import express from "express";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema.js";
import { createLogger } from "../logger.js";
import { createBullMqConnection } from "../modules/jobs/connection.js";
import {
  FLOWLEDGER_QUEUE_NAME,
  FLOWLEDGER_QUEUE_PREFIX,
  JOB_NAMES,
} from "../modules/jobs/constants.js";
import { JobDiscoveryService } from "../modules/jobs/discovery.js";
import { PaymentJobHandlers } from "../modules/jobs/handlers.js";
import { ReconciliationRetryTracker } from "../modules/jobs/retry-tracker.js";
import {
  checkoutRequestFingerprint,
  DrizzlePaymentLinkRepository,
} from "../modules/payment-links/repository.js";
import { configurePaymentLinkRoutes } from "../modules/payment-links/routes.js";
import { DrizzlePaymentRepository } from "../modules/payments/repository.js";
import {
  ANVIL_DEV_PRIVATE_KEY,
  LOCAL_CRYPTO_CHAIN_ID,
  MOCK_USDC_ABI,
} from "../modules/payment-providers/crypto/constants.js";
import { createDeploymentIdentityBytes } from "../modules/payment-providers/crypto/identity.js";
import { CryptoPaymentProvider } from "../modules/payment-providers/crypto/provider.js";
import { configureCryptoRoutes } from "../modules/payment-providers/crypto/routes.js";
import {
  assertLocalChain,
  normalizeAddress,
  readOnChainChainInstanceId,
  type CryptoRpcConfig,
} from "../modules/payment-providers/crypto/rpc.js";
import { CryptoDemoSubmitter } from "../modules/payment-providers/crypto/submit.js";
import { ProviderReconciliationService } from "../modules/payment-providers/reconciliation-service.js";
import { ProviderRegistry } from "../modules/payment-providers/registry.js";
import {
  createNodeRedisKeyValueStore,
  SimulatorCoordinationStore,
} from "../modules/payment-providers/simulator/coordination.js";
import { LocalPaymentSimulator } from "../modules/payment-providers/simulator/provider.js";
import {
  AmbiguousProviderError,
  type CheckoutProvider,
  type ProviderCheckoutSession,
} from "../modules/payment-providers/types.js";
import { ProviderWebhookService } from "../modules/payment-providers/webhook-service.js";
import { createRedis } from "../redis/client.js";
import { assertIsolatedIntegrationTargets } from "../testing/integration-safety.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const isolatedRpcUrl =
  process.env.TEST_CRYPTO_ISOLATED_RPC_URL ?? process.env.CRYPTO_ISOLATED_RPC_URL;

if (!databaseUrl || !redisUrl) {
  throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required for integration tests");
}
if (!isolatedRpcUrl) {
  throw new Error(
    "TEST_CRYPTO_ISOLATED_RPC_URL or CRYPTO_ISOLATED_RPC_URL is required (must target ephemeral anvil-isolated, never live anvil)",
  );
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
const WEBHOOK_SECRET = "hardening-simulator-webhook-secret-32-chars";
const QUEUE_PREFIX = `${FLOWLEDGER_QUEUE_PREFIX}:hardening:${randomUUID().slice(0, 8)}`;

async function loadMockUsdcArtifact(): Promise<{ abi: unknown; bytecode: string }> {
  const artifactPath = new URL(
    "../../../../packages/contracts/out/MockUSDC.sol/MockUSDC.json",
    import.meta.url,
  );
  const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as {
    abi: unknown;
    bytecode: { object?: string } | string;
  };
  const bytecode =
    typeof artifact.bytecode === "string"
      ? artifact.bytecode
      : String(artifact.bytecode.object ?? "");
  if (!bytecode.startsWith("0x")) throw new Error("MockUSDC bytecode missing");
  return { abi: artifact.abi, bytecode };
}

function createIsolatedRpc(): JsonRpcProvider {
  return new JsonRpcProvider(isolatedRpcUrl!, Number(LOCAL_CRYPTO_CHAIN_ID), {
    staticNetwork: true,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
}

async function mineBlocks(rpc: JsonRpcProvider, count: number): Promise<void> {
  await rpc.send("anvil_mine", [toBeHex(count)]);
}

async function createTenantAndLink(amountMinor = 3200n) {
  const user = await pool.query<{ id: string }>(
    "insert into users(email, first_name, last_name, password_hash) values ($1,$2,$3,$4) returning id",
    [`hardening-${randomUUID()}@example.com`, "Hardening", "Tester", "hash"],
  );
  const merchant = await pool.query<{ id: string }>(
    "insert into merchants(name, slug, default_currency, status) values ($1,$2,$3,$4) returning id",
    ["Hardening Store", `hardening-store-${randomUUID()}`, "USD", "active"],
  );
  const userId = user.rows[0]!.id;
  const merchantId = merchant.rows[0]!.id;
  await pool.query("insert into merchant_members(merchant_id, user_id, role) values ($1,$2,$3)", [
    merchantId,
    userId,
    "owner",
  ]);
  const link = await pool.query<{ id: string; public_token: string }>(
    `insert into payment_links(
       merchant_id, reference, public_token, title, description, amount_minor, currency, status, created_by_user_id
     ) values ($1,$2,$3,$4,$5,$6,'USD','active',$7)
     returning id, public_token`,
    [
      merchantId,
      `plink_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      randomUUID().replaceAll("-", ""),
      "Hardening Invoice",
      null,
      amountMinor.toString(),
      userId,
    ],
  );
  return { userId, merchantId, linkId: link.rows[0]!.id, token: link.rows[0]!.public_token };
}

async function createSimulatorCheckout(simulator: LocalPaymentSimulator, amountMinor = 3200n) {
  const tenant = await createTenantAndLink(amountMinor);
  const repo = new DrizzlePaymentLinkRepository(database, simulator);
  const created = await repo.initiateCheckout(tenant.token, {
    idempotencyKey: randomUUID(),
    requestFingerprint: checkoutRequestFingerprint(null),
    customerEmail: null,
  });
  if (created.outcome !== "created") throw new Error("Expected simulator checkout creation");
  const providerSessionId = new URL(created.value.redirectUrl!).pathname.split("/").at(-1)!;
  const [checkout] = await database
    .select()
    .from(schema.checkoutSessions)
    .where(eq(schema.checkoutSessions.publicToken, created.value.checkoutToken))
    .limit(1);
  if (!checkout) throw new Error("Expected persisted simulator checkout session");
  return { tenant, checkout, providerSessionId, checkoutToken: created.value.checkoutToken };
}

async function createCryptoCheckout(cryptoProvider: CryptoPaymentProvider, amountMinor = 4500n) {
  const tenant = await createTenantAndLink(amountMinor);
  const repo = new DrizzlePaymentLinkRepository(database, cryptoProvider);
  const created = await repo.initiateCheckout(tenant.token, {
    idempotencyKey: randomUUID(),
    requestFingerprint: checkoutRequestFingerprint(null),
    customerEmail: null,
  });
  if (created.outcome !== "created") throw new Error("Expected crypto checkout creation");
  const [checkout] = await database
    .select()
    .from(schema.checkoutSessions)
    .where(eq(schema.checkoutSessions.publicToken, created.value.checkoutToken))
    .limit(1);
  const [intent] = await database
    .select()
    .from(schema.cryptoPaymentIntents)
    .where(eq(schema.cryptoPaymentIntents.checkoutSessionId, checkout!.id))
    .limit(1);
  if (!checkout || !intent) throw new Error("Expected persisted crypto checkout & intent");
  return { tenant, checkout, intent, checkoutToken: created.value.checkoutToken };
}

describe("Payment lifecycle & multi-provider reconciliation hardening integration", () => {
  let rpc: JsonRpcProvider;
  let deployer: Wallet;
  let token: Contract;
  let cryptoConfig: CryptoRpcConfig;
  let simulator: LocalPaymentSimulator;
  let cryptoProvider: CryptoPaymentProvider;
  let submitter: CryptoDemoSubmitter;
  let paymentRepo: DrizzlePaymentRepository;

  beforeAll(async () => {
    await redis.connect();
    await pool.query("drop schema if exists public cascade; create schema public;");
    const drizzleDir = new URL("../../drizzle/", import.meta.url);
    const files = (await readdir(drizzleDir)).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files) {
      await pool.query(await readFile(new URL(file, drizzleDir), "utf8"));
    }

    rpc = createIsolatedRpc();
    await assertLocalChain(rpc, LOCAL_CRYPTO_CHAIN_ID);
    deployer = new Wallet(ANVIL_DEV_PRIVATE_KEY, rpc);
    const artifact = await loadMockUsdcArtifact();
    const factory = new ContractFactory(artifact.abi as never, artifact.bytecode, deployer);
    const identityBytes = createDeploymentIdentityBytes();
    const deployed = await factory.deploy(deployer.address, 1_000_000_000_000n, identityBytes);
    await deployed.waitForDeployment();
    const receipt = await deployed.deploymentTransaction()?.wait();
    const tokenAddress = normalizeAddress(await deployed.getAddress());
    const chainInstanceId = await readOnChainChainInstanceId(rpc, tokenAddress);
    const now = new Date();
    await database.insert(schema.cryptoChainDeployments).values({
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      chainInstanceId,
      tokenAddress,
      tokenSymbol: "mUSDC",
      tokenDecimals: 6,
      tokenName: "FlowLedger Test USD",
      deployerAddress: normalizeAddress(deployer.address),
      deploymentTxHash: receipt?.hash ?? null,
      createdAt: now,
      updatedAt: now,
    });
    token = new Contract(tokenAddress, MOCK_USDC_ABI, deployer);

    cryptoConfig = {
      rpcUrl: isolatedRpcUrl!,
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      requestTimeoutMs: 8_000,
      tokenAddress,
      chainInstanceId,
      requiredConfirmations: 3,
      demoFundingEnabled: true,
      demoPrivateKey: ANVIL_DEV_PRIVATE_KEY,
    };

    simulator = new LocalPaymentSimulator(database, {
      publicAppUrl: PUBLIC_APP_URL,
      webhookSecret: WEBHOOK_SECRET,
      coordination,
    });
    cryptoProvider = new CryptoPaymentProvider(database, cryptoConfig, PUBLIC_APP_URL);
    submitter = new CryptoDemoSubmitter(database, cryptoConfig);
    paymentRepo = new DrizzlePaymentRepository(database);
  }, 60_000);

  afterAll(async () => {
    await redis.close();
    await pool.end();
  });

  function buildMultiProviderStack(
    defaultProviderId: "local_simulator" | "local_crypto",
    options?: {
      retryTracker?: ReconciliationRetryTracker;
      extraProviders?: CheckoutProvider[];
    },
  ) {
    const providers = [
      { provider: simulator },
      { provider: cryptoProvider, accountScope: cryptoConfig.chainInstanceId },
      ...(options?.extraProviders ?? []).map((provider) => ({ provider })),
    ];
    const registry = new ProviderRegistry({
      defaultProviderId,
      providers,
      unavailableReasons: { stripe_test: "stripe_credentials_unconfigured" },
    });
    const webhooks = new ProviderWebhookService(database, registry);
    const reconciliation = new ProviderReconciliationService(database, registry, webhooks);
    const discovery = new JobDiscoveryService(database, null);
    const handlers = new PaymentJobHandlers({
      database,
      discovery,
      reconciliation,
      logger: createLogger("silent"),
      defaultBatchSize: 50,
      retryTracker: options?.retryTracker,
    });
    return { registry, webhooks, reconciliation, discovery, handlers };
  }

  it("reconciles historical simulator payments when default PAYMENT_PROVIDER switches to crypto", async () => {
    // 1. Create simulator checkouts while simulator is active.
    const paidSim = await createSimulatorCheckout(simulator, 3100n);
    const expiredSim = await createSimulatorCheckout(simulator, 3200n);
    const processingSim = await createSimulatorCheckout(simulator, 3300n);

    await simulator.applyScenario(paidSim.providerSessionId, "succeed");
    await simulator.applyScenario(processingSim.providerSessionId, "pending");
    await pool.query(
      `update simulator_checkout_states set expires_at = now() - interval '5 minutes' where provider_session_id = $1`,
      [expiredSim.providerSessionId],
    );
    await pool.query(
      `update checkout_sessions
       set created_at = now() - interval '10 minutes',
           expires_at = now() - interval '5 minutes'
       where id = any($1::uuid[])`,
      [[expiredSim.checkout.id, processingSim.checkout.id]],
    );

    // 2. Switch default provider to crypto and run multi-provider sweep.
    const { handlers } = buildMultiProviderStack("local_crypto");
    await handlers.process({
      id: "multi-sim-under-crypto",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 50 },
      attemptsMade: 0,
    } as never);

    const rows = await pool.query<{ id: string; status: string; fee_status: string }>(
      "select id, status, fee_status from payments where id = any($1::uuid[])",
      [
        [
          paidSim.checkout.paymentId,
          expiredSim.checkout.paymentId,
          processingSim.checkout.paymentId,
        ],
      ],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r]));

    expect(byId.get(paidSim.checkout.paymentId)).toEqual(
      expect.objectContaining({ status: "succeeded", fee_status: "known" }),
    );
    expect(byId.get(expiredSim.checkout.paymentId)?.status).toBe("expired");
    // Async processing payment must NOT be blindly expired when local checkout expires.
    expect(byId.get(processingSim.checkout.paymentId)?.status).toBe("processing");
  }, 60_000);

  it("reconciles historical crypto payments while simulator is the default provider", async () => {
    const ctx = await createCryptoCheckout(cryptoProvider, 4100n);
    const transferFn = token.transfer!.bind(token);
    const tx = await transferFn(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await tx.wait();
    await mineBlocks(rpc, 4);

    // Default provider is simulator, yet historical crypto session is discovered and settled.
    const { handlers } = buildMultiProviderStack("local_simulator");
    await handlers.process({
      id: "multi-crypto-under-sim",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 50 },
      attemptsMade: 0,
    } as never);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).toBe("succeeded");
    expect(payment?.feeMinor).toBe(0n);
    expect(payment?.feeStatus).toBe("not_applicable");
  }, 60_000);

  it("handles unconfigured historical providers safely without fabricating payment status or starving others", async () => {
    const simCtx = await createSimulatorCheckout(simulator, 2100n);
    await simulator.applyScenario(simCtx.providerSessionId, "succeed");

    // Persist a historical stripe_test checkout while stripe_test is unconfigured.
    const stripeTenant = await createTenantAndLink(5500n);
    const now = new Date();
    const [stripePayment] = await database
      .insert(schema.payments)
      .values({
        merchantId: stripeTenant.merchantId,
        reference: `pay_stripe_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
        amountMinor: 5500n,
        feeMinor: 0n,
        feeStatus: "pending",
        currency: "USD",
        status: "pending",
        paymentMethod: "card",
        provider: "stripe_test",
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    const [stripeCheckout] = await database
      .insert(schema.checkoutSessions)
      .values({
        paymentLinkId: stripeTenant.linkId,
        merchantId: stripeTenant.merchantId,
        paymentId: stripePayment!.id,
        publicToken: randomUUID().replaceAll("-", ""),
        idempotencyKey: randomUUID(),
        requestFingerprint: checkoutRequestFingerprint(null),
        status: "pending",
        amountMinor: 5500n,
        currency: "USD",
        expiresAt: new Date(now.getTime() + 30 * 60_000),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await database.insert(schema.paymentProviderSessions).values({
      checkoutSessionId: stripeCheckout!.id,
      paymentId: stripePayment!.id,
      merchantId: stripeTenant.merchantId,
      provider: "stripe_test",
      providerIdempotencyKey: `stripe_test_${randomUUID()}`,
      requestFingerprint: checkoutRequestFingerprint(null),
      status: "created",
      providerSessionId: `cs_test_${randomUUID().replaceAll("-", "")}`,
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_example",
      providerExpiresAt: new Date(now.getTime() + 30 * 60_000),
      createdAt: new Date(now.getTime() - 3_600_000),
      updatedAt: new Date(now.getTime() - 3_600_000),
    });

    const retryTracker = new ReconciliationRetryTracker();
    const { handlers } = buildMultiProviderStack("local_crypto", { retryTracker });

    const sweep1 = await handlers.process({
      id: "unconfigured-sweep-1",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 50 },
      attemptsMade: 0,
    } as never);
    expect((sweep1.outcomes as string[]).includes("provider_unconfigured")).toBe(true);

    // Unconfigured stripe_test payment must NOT be mutated to failed or succeeded.
    const [recheckedStripePayment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, stripePayment!.id))
      .limit(1);
    const [recheckedStripeOp] = await database
      .select()
      .from(schema.paymentProviderSessions)
      .where(eq(schema.paymentProviderSessions.checkoutSessionId, stripeCheckout!.id))
      .limit(1);
    expect(recheckedStripePayment?.status).toBe("pending");
    expect(recheckedStripeOp?.status).toBe("reconciliation_required");

    // Healthy simulator checkout still succeeded in the same sweep.
    const [recheckedSim] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, simCtx.checkout.paymentId))
      .limit(1);
    expect(recheckedSim?.status).toBe("succeeded");

    // Subsequent sweep skips the deferred unconfigured session.
    expect(retryTracker.shouldSkip(stripeCheckout!.id).skip).toBe(true);
  }, 60_000);

  it("preserves valid late settlement after checkout expiration and deduplicates concurrent webhooks + reconciliation", async () => {
    const ctx = await createSimulatorCheckout(simulator, 6400n);
    const { webhooks, reconciliation, handlers } = buildMultiProviderStack("local_simulator");

    // Expire local checkout first.
    await pool.query(
      `update checkout_sessions set created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' where id = $1`,
      [ctx.checkout.id],
    );
    await handlers.process({
      id: "late-expire-checkout",
      name: JOB_NAMES.checkoutExpire,
      data: { batchSize: 25 },
      attemptsMade: 0,
    } as never);

    // Late authoritative settlement arrives: deliver duplicate webhooks concurrently with reconciliation.
    const applied = await simulator.applyScenario(ctx.providerSessionId, "succeed");
    const event = applied.events[0]!;

    await Promise.all([
      webhooks.processForProvider("local_simulator", event),
      webhooks.processForProvider("local_simulator", event),
      reconciliation.reconcileDetailed(ctx.checkout.id),
      reconciliation.reconcileDetailed(ctx.checkout.id),
    ]);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    const events = await database
      .select()
      .from(schema.paymentEvents)
      .where(eq(schema.paymentEvents.paymentId, ctx.checkout.paymentId));

    expect(payment?.status).toBe("succeeded");
    expect(payment?.feeStatus).toBe("known");
    expect(payment?.feeMinor).toBe(215n); // 30 + floor(6400 * 29 / 1000) = 30 + 185 = 215
    expect(events.filter((e) => e.eventType === "status_changed")).toHaveLength(1);
  }, 60_000);

  it("handles repeated reconciliation across multiple BullMQ workers and recovers after worker interruption", async () => {
    const connection = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    const workerConnA = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    const workerConnB = createBullMqConnection(redisUrl!, {
      connectTimeoutMs: 2_000,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });
    await Promise.all([connection.connect(), workerConnA.connect(), workerConnB.connect()]);

    const prefix = `${QUEUE_PREFIX}:multiworker`;
    const queue = new Queue(FLOWLEDGER_QUEUE_NAME, { connection, prefix });
    const ctx = await createSimulatorCheckout(simulator, 7200n);
    const interruptedCtx = await createSimulatorCheckout(simulator, 7300n);
    await simulator.applyScenario(ctx.providerSessionId, "succeed");

    const stackA = buildMultiProviderStack("local_crypto");
    const stackB = buildMultiProviderStack("local_simulator");

    const workerA = new Worker(FLOWLEDGER_QUEUE_NAME, async (job) => stackA.handlers.process(job), {
      connection: workerConnA,
      prefix,
      concurrency: 2,
    });
    const workerB = new Worker(FLOWLEDGER_QUEUE_NAME, async (job) => stackB.handlers.process(job), {
      connection: workerConnB,
      prefix,
      concurrency: 2,
    });

    try {
      expect(FLOWLEDGER_QUEUE_NAME).toBe("flowledger-payments");

      // Enqueue repeated reconciliation across both workers concurrently.
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          queue.add(
            JOB_NAMES.paymentReconcile,
            { checkoutSessionId: ctx.checkout.id },
            { jobId: `multi-worker-reconcile-${i}` },
          ),
        ),
      );

      // Wait until payment transitions to succeeded.
      for (let i = 0; i < 40; i += 1) {
        const [p] = await database
          .select({ status: schema.payments.status })
          .from(schema.payments)
          .where(eq(schema.payments.id, ctx.checkout.paymentId))
          .limit(1);
        if (p?.status === "succeeded") break;
        await new Promise((r) => setTimeout(r, 100));
      }

      const events = await database
        .select()
        .from(schema.paymentEvents)
        .where(eq(schema.paymentEvents.paymentId, ctx.checkout.paymentId));
      expect(events.filter((e) => e.eventType === "status_changed")).toHaveLength(1);

      // Simulate Worker A interruption while interruptedCtx settles in provider.
      await workerA.close();
      await simulator.applyScenario(interruptedCtx.providerSessionId, "succeed");

      // Worker B (or a restarted worker) rediscovers durably from PostgreSQL.
      await queue.add(
        JOB_NAMES.paymentReconcileSweep,
        { batchSize: 50 },
        { jobId: "post-interruption-rediscovery" },
      );

      for (let i = 0; i < 40; i += 1) {
        const [p] = await database
          .select({ status: schema.payments.status })
          .from(schema.payments)
          .where(eq(schema.payments.id, interruptedCtx.checkout.paymentId))
          .limit(1);
        if (p?.status === "succeeded") break;
        await new Promise((r) => setTimeout(r, 100));
      }

      const [recovered] = await database
        .select({ status: schema.payments.status })
        .from(schema.payments)
        .where(eq(schema.payments.id, interruptedCtx.checkout.paymentId))
        .limit(1);
      expect(recovered?.status).toBe("succeeded");
    } finally {
      await workerA.close().catch(() => undefined);
      await workerB.close().catch(() => undefined);
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await Promise.all([
        connection.quit().catch(() => undefined),
        workerConnA.quit().catch(() => undefined),
        workerConnB.quit().catch(() => undefined),
      ]);
    }
  }, 60_000);

  it("synchronizes provider session status for async failure and post-confirmation crypto reorg without reversing succeeded payment", async () => {
    // 1. Simulator async payment failure synchronizes pps.status = 'failed' and payment.status = 'failed'.
    const failCtx = await createSimulatorCheckout(simulator, 2900n);
    const { webhooks, reconciliation } = buildMultiProviderStack("local_simulator");
    const failEvents = await simulator.applyScenario(failCtx.providerSessionId, "fail");
    for (const evt of failEvents.events) {
      await webhooks.processForProvider("local_simulator", evt);
    }
    const [failedPay] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, failCtx.checkout.paymentId))
      .limit(1);
    const [failedOp] = await database
      .select()
      .from(schema.paymentProviderSessions)
      .where(eq(schema.paymentProviderSessions.checkoutSessionId, failCtx.checkout.id))
      .limit(1);
    expect(failedPay?.status).toBe("failed");
    expect(failedOp?.status).toBe("failed");

    // 2. Post-confirmation crypto reorg marks evidence investigation_required and
    //    pps.status = 'reconciliation_required' while preserving payment.status = 'succeeded'.
    const snapshotId = (await rpc.send("evm_snapshot", [])) as string;
    const cryptoCtx = await createCryptoCheckout(cryptoProvider, 3500n);
    const transferFn = token.transfer!.bind(token);
    const tx = await transferFn(
      cryptoCtx.intent.receivingAddress,
      cryptoCtx.intent.amountTokenAtomic,
    );
    await tx.wait();
    await mineBlocks(rpc, 4);

    await reconciliation.reconcileDetailed(cryptoCtx.checkout.id);
    const [settled] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, cryptoCtx.checkout.paymentId))
      .limit(1);
    expect(settled?.status).toBe("succeeded");

    // Revert ephemeral Anvil snapshot and mine replacement blocks to simulate reorg.
    await rpc.send("evm_revert", [snapshotId]);
    await mineBlocks(rpc, 5);

    await reconciliation.reconcileDetailed(cryptoCtx.checkout.id);
    const [afterReorgPayment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, cryptoCtx.checkout.paymentId))
      .limit(1);
    const [afterReorgOp] = await database
      .select()
      .from(schema.paymentProviderSessions)
      .where(eq(schema.paymentProviderSessions.checkoutSessionId, cryptoCtx.checkout.id))
      .limit(1);
    const [afterReorgEvidence] = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.intentId, cryptoCtx.intent.id))
      .limit(1);

    expect(afterReorgPayment?.status).toBe("succeeded");
    expect(afterReorgOp?.status).toBe("reconciliation_required");
    expect(afterReorgEvidence?.confirmationState).toBe("investigation_required");
    expect(afterReorgEvidence?.diagnosticCode).toBe("post_confirmation_reorg");
  }, 60_000);

  it("quarantines crypto chain identity mismatch after bounded attempts without starving healthy sessions", async () => {
    const poisoned = await createCryptoCheckout(cryptoProvider, 4200n);
    const healthy = await createSimulatorCheckout(simulator, 4300n);
    await simulator.applyScenario(healthy.providerSessionId, "succeed");

    await pool.query(
      `update crypto_payment_intents set chain_instance_id = 'flchain_replaced_historical_9999' where id = $1`,
      [poisoned.intent.id],
    );

    const retryTracker = new ReconciliationRetryTracker({
      local_crypto: { maxPermanentAttempts: 2, permanentCooldownMs: 3_600_000 },
    });
    const { handlers } = buildMultiProviderStack("local_crypto", { retryTracker });

    // Sweep 1: hits chain_instance_mismatch -> escalates pps.status = 'reconciliation_required',
    // preserves payment.status = 'pending', and still settles healthy simulator checkout.
    await handlers.process({
      id: "poison-sweep-1",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 50 },
      attemptsMade: 0,
    } as never);

    const [poisonPay] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, poisoned.checkout.paymentId))
      .limit(1);
    const [poisonOp] = await database
      .select()
      .from(schema.paymentProviderSessions)
      .where(eq(schema.paymentProviderSessions.checkoutSessionId, poisoned.checkout.id))
      .limit(1);
    const [healthyPay] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, healthy.checkout.paymentId))
      .limit(1);
    expect(poisonPay?.status).toBe("pending");
    expect(poisonOp?.status).toBe("reconciliation_required");
    expect(healthyPay?.status).toBe("succeeded");

    // Sweep 2 hits ceiling (2 attempts) -> quarantined.
    await handlers.process({
      id: "poison-sweep-2",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 50 },
      attemptsMade: 0,
    } as never);
    expect(retryTracker.shouldSkip(poisoned.checkout.id)).toEqual(
      expect.objectContaining({ skip: true, reason: "quarantined" }),
    );

    // Sweep 3 skips quarantined session completely.
    const sweep3 = await handlers.process({
      id: "poison-sweep-3",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 50 },
      attemptsMade: 0,
    } as never);
    expect(Number(sweep3.skippedCoolingDown)).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("serializes cross-checkout signer nonces cleanly under concurrent demo funding across 4 checkouts", async () => {
    const checkouts = await Promise.all([
      createCryptoCheckout(cryptoProvider, 1500n),
      createCryptoCheckout(cryptoProvider, 1600n),
      createCryptoCheckout(cryptoProvider, 1700n),
      createCryptoCheckout(cryptoProvider, 1800n),
    ]);

    // Fire all 4 demo funding calls concurrently against the SAME ANVIL_DEV_ADDRESS signer.
    const results = await Promise.all(
      checkouts.map((ctx) =>
        submitter.sendTestTokens({
          providerSessionId: ctx.intent.providerSessionId,
          checkoutToken: ctx.checkoutToken,
          idempotencyKey: `cross-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
        }),
      ),
    );

    for (const res of results) {
      expect(res.outcome).toBe("submitted");
    }

    const submissionRows = await pool.query<{ nonce: number; state: string; tx_hash: string }>(
      `select nonce, state, tx_hash from crypto_submission_intents
       where payment_intent_id = any($1::uuid[])
       order by nonce asc`,
      [checkouts.map((c) => c.intent.id)],
    );
    expect(submissionRows.rows).toHaveLength(4);
    const nonces = submissionRows.rows.map((r) => Number(r.nonce));
    expect(new Set(nonces).size).toBe(4);
    // Strict monotonic sequence with zero gaps or collisions.
    for (let i = 1; i < nonces.length; i += 1) {
      expect(nonces[i]).toBe(nonces[i - 1]! + 1);
    }

    await mineBlocks(rpc, 4);
    const { reconciliation } = buildMultiProviderStack("local_crypto");
    await Promise.all(checkouts.map((ctx) => reconciliation.reconcileDetailed(ctx.checkout.id)));

    for (const ctx of checkouts) {
      const [pay] = await database
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.id, ctx.checkout.paymentId))
        .limit(1);
      expect(pay?.status).toBe("succeeded");
    }
  }, 90_000);

  it("recovers cleanly after a transient provider outage once availability is restored", async () => {
    const ctx = await createSimulatorCheckout(simulator, 5100n);
    await simulator.applyScenario(ctx.providerSessionId, "succeed");

    let providerOutage = true;
    const flakySimulator: CheckoutProvider = {
      id: "local_simulator",
      createCheckout: (req, key) => simulator.createCheckout(req, key),
      verifyWebhook: (payload, sig) => simulator.verifyWebhook(payload, sig),
      retrieveCheckout: async (sessionId): Promise<ProviderCheckoutSession> => {
        if (providerOutage) {
          throw new AmbiguousProviderError("Temporary provider outage", "provider_unavailable");
        }
        return simulator.retrieveCheckout(sessionId);
      },
    };

    const registry = new ProviderRegistry({
      defaultProviderId: "local_simulator",
      providers: [{ provider: flakySimulator }],
    });
    const webhooks = new ProviderWebhookService(database, registry);
    const reconciliation = new ProviderReconciliationService(database, registry, webhooks);
    const discovery = new JobDiscoveryService(database, "local_simulator");
    const retryTracker = new ReconciliationRetryTracker({
      local_simulator: { baseDelayMs: 50, maxDelayMs: 200, maxTransientAttempts: 4 },
    });
    const handlers = new PaymentJobHandlers({
      database,
      discovery,
      reconciliation,
      logger: createLogger("silent"),
      defaultBatchSize: 25,
      retryTracker,
    });

    // Sweep during outage: payment remains pending, operation stays created, session backs off.
    await handlers.process({
      id: "outage-sweep",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 25 },
      attemptsMade: 0,
    } as never);

    const [duringOutagePay] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(duringOutagePay?.status).toBe("pending");
    expect(retryTracker.getState(ctx.checkout.id)?.kind).toBe("transient");

    // Restore provider availability and wait past short backoff window.
    providerOutage = false;
    await new Promise((r) => setTimeout(r, 80));

    await handlers.process({
      id: "recovery-sweep",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 25 },
      attemptsMade: 0,
    } as never);

    const [recoveredPay] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(recoveredPay?.status).toBe("succeeded");
    expect(retryTracker.getState(ctx.checkout.id)).toBeUndefined();
  }, 60_000);

  it("enforces merchant isolation, observational GET vs coalesced POST refresh, and backlog observability", async () => {
    const merchantA = await createCryptoCheckout(cryptoProvider, 2800n);
    const merchantB = await createTenantAndLink(2800n);

    // Merchant B cannot access Merchant A's payment details or events.
    const crossDetail = await paymentRepo.detail(
      merchantB.userId,
      merchantB.merchantId,
      merchantA.checkout.paymentId,
    );
    expect(crossDetail.access).toBe("authorized");
    if (crossDetail.access === "authorized") {
      expect(crossDetail.value).toBeUndefined();
    }
    const crossEvents = await paymentRepo.events(
      merchantB.userId,
      merchantB.merchantId,
      merchantA.checkout.paymentId,
    );
    expect(crossEvents.access).toBe("authorized");
    if (crossEvents.access === "authorized") {
      expect(crossEvents.value).toBeUndefined();
    }

    // Observational GET must NOT mutate payment status even after on-chain confirmation.
    const transferFn = token.transfer!.bind(token);
    const tx = await transferFn(
      merchantA.intent.receivingAddress,
      merchantA.intent.amountTokenAtomic,
    );
    await tx.wait();
    await mineBlocks(rpc, 4);

    const { reconciliation, discovery } = buildMultiProviderStack("local_crypto");
    const app = express();
    app.use(express.json());
    configureCryptoRoutes(app, {
      database,
      reconciliation,
      submitter,
      config: cryptoConfig,
      checkoutRateLimiter: { consume: async () => undefined } as never,
      allowedOrigins: new Set([PUBLIC_APP_URL]),
    });
    const linkRepo = new DrizzlePaymentLinkRepository(database, cryptoProvider);
    configurePaymentLinkRoutes(app, {
      repository: linkRepo,
      rateLimiter: { consume: async () => undefined },
      csrf: { csrfSynchronisedProtection: (_req, _res, next) => next() } as never,
      allowedOrigins: new Set([PUBLIC_APP_URL]),
      reconciliation,
    });

    const getBeforeRefresh = await request(app)
      .get(`/api/v1/public/crypto/checkout/${merchantA.intent.providerSessionId}`)
      .set("Origin", PUBLIC_APP_URL);
    expect(getBeforeRefresh.status).toBe(200);
    expect(getBeforeRefresh.body.paymentStatus).toBe("pending");

    // Backlog metrics expose unresolved count & age before settlement.
    const backlog = await discovery.getReconciliationBacklogMetrics();
    expect(backlog.totalRecoverable).toBeGreaterThanOrEqual(1);
    expect(backlog.byProvider.some((b) => b.provider === "local_crypto")).toBe(true);

    // Concurrent explicit POST refreshes coalesce and settle exactly once.
    const [r1, r2, r3] = await Promise.all([
      request(app)
        .post(`/api/v1/public/crypto/checkout/${merchantA.intent.providerSessionId}/refresh`)
        .set("Origin", PUBLIC_APP_URL)
        .send({}),
      request(app)
        .post(`/api/v1/public/crypto/checkout/${merchantA.intent.providerSessionId}/refresh`)
        .set("Origin", PUBLIC_APP_URL)
        .send({}),
      request(app)
        .post(`/api/v1/public/checkout/${merchantA.checkoutToken}/refresh`)
        .set("Origin", PUBLIC_APP_URL)
        .send({}),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(r1.body.status).toBe("succeeded");
    expect(r3.body.status).toBe("succeeded");

    const statusEvents = await database
      .select()
      .from(schema.paymentEvents)
      .where(eq(schema.paymentEvents.paymentId, merchantA.checkout.paymentId));
    expect(statusEvents.filter((e) => e.eventType === "status_changed")).toHaveLength(1);
  }, 60_000);
});
