import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  getCreateAddress,
  toBeHex,
} from "ethers";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import express from "express";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema.js";
import { createLogger } from "../logger.js";
import { JOB_NAMES } from "../modules/jobs/constants.js";
import { JobDiscoveryService } from "../modules/jobs/discovery.js";
import { PaymentJobHandlers } from "../modules/jobs/handlers.js";
import {
  checkoutRequestFingerprint,
  DrizzlePaymentLinkRepository,
} from "../modules/payment-links/repository.js";
import { DrizzlePaymentRepository } from "../modules/payments/repository.js";
import {
  ANVIL_DEV_PRIVATE_KEY,
  LOCAL_CRYPTO_CHAIN_ID,
  MOCK_USDC_ABI,
} from "../modules/payment-providers/crypto/constants.js";
import { createDeploymentIdentityBytes } from "../modules/payment-providers/crypto/identity.js";
import { usdMinorToTokenAtomic } from "../modules/payment-providers/crypto/money.js";
import { CryptoPaymentProvider } from "../modules/payment-providers/crypto/provider.js";
import { configureCryptoRoutes } from "../modules/payment-providers/crypto/routes.js";
import {
  assertLocalChain,
  assertTrustedDeployment,
  normalizeAddress,
  readOnChainChainInstanceId,
  type CryptoRpcConfig,
} from "../modules/payment-providers/crypto/rpc.js";
import { CryptoDemoSubmitter } from "../modules/payment-providers/crypto/submit.js";
import { DefiniteProviderError } from "../modules/payment-providers/types.js";
import { ProviderReconciliationService } from "../modules/payment-providers/reconciliation-service.js";
import { ProviderWebhookService } from "../modules/payment-providers/webhook-service.js";
import { assertIsolatedIntegrationTargets } from "../testing/integration-safety.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const rpcUrl = process.env.CRYPTO_RPC_URL ?? process.env.TEST_CRYPTO_RPC_URL;
if (!databaseUrl || !redisUrl) {
  throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required for integration tests");
}
if (!rpcUrl) {
  throw new Error(
    "CRYPTO_RPC_URL or TEST_CRYPTO_RPC_URL is required for crypto blockchain integration tests",
  );
}
assertIsolatedIntegrationTargets(databaseUrl, redisUrl);

const pool = new pg.Pool({ connectionString: databaseUrl });
const database = drizzle(pool, { schema });
const PUBLIC_APP_URL = "http://localhost:4173";
const isolatedRpcUrl =
  process.env.CRYPTO_ISOLATED_RPC_URL ??
  process.env.TEST_CRYPTO_ISOLATED_RPC_URL ??
  "http://127.0.0.1:18545";

async function loadArtifact(): Promise<{ abi: unknown; bytecode: string }> {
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
  if (!bytecode.startsWith("0x")) throw new Error("MockUSDC bytecode missing; run forge build");
  return { abi: artifact.abi, bytecode };
}

async function mineBlocks(rpc: JsonRpcProvider, count: number): Promise<void> {
  await rpc.send("anvil_mine", [toBeHex(count)]);
}

function createTestRpcProvider(
  targetRpcUrl: string,
  chainId = Number(LOCAL_CRYPTO_CHAIN_ID),
): JsonRpcProvider {
  // Disable ethers' default 250ms _perform cache so immediate sequential Anvil transactions
  // and snapshot/revert assertions always read live pending nonces and canonical chain state.
  return new JsonRpcProvider(targetRpcUrl, chainId, {
    staticNetwork: true,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
}

async function deployMockUsdc(
  signer: Wallet,
  artifact: { abi: unknown; bytecode: string },
): Promise<{
  tokenAddress: string;
  chainInstanceId: string;
  deploymentTxHash: string | null;
  contract: Contract;
}> {
  const provider = signer.provider;
  if (!(provider instanceof JsonRpcProvider)) {
    throw new Error("deployMockUsdc requires a JsonRpcProvider signer");
  }
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, signer);
  const deploymentIdentity = createDeploymentIdentityBytes();
  const contract = await factory.deploy(signer.address, 1_000_000_000_000n, deploymentIdentity);
  await contract.waitForDeployment();
  const deployTx = contract.deploymentTransaction();
  const deployReceipt = deployTx ? await deployTx.wait() : null;
  if (deployTx && (!deployReceipt || deployReceipt.status !== 1)) {
    throw new Error("MockUSDC deployment transaction did not confirm");
  }
  const tokenAddress = normalizeAddress(await contract.getAddress());
  const chainInstanceId = await readOnChainChainInstanceId(provider, tokenAddress);
  await assertTrustedDeployment(provider, tokenAddress, chainInstanceId);
  return {
    tokenAddress,
    chainInstanceId,
    deploymentTxHash: deployTx?.hash ?? null,
    contract: new Contract(tokenAddress, MOCK_USDC_ABI, provider),
  };
}

async function waitForStatus(
  paymentId: string,
  status: string,
  reconcile: () => Promise<unknown>,
  attempts = 40,
): Promise<typeof schema.payments.$inferSelect | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await reconcile();
    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, paymentId))
      .limit(1);
    if (payment?.status === status) return payment;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const [payment] = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, paymentId))
    .limit(1);
  return payment;
}

describe("local crypto checkout real infrastructure", () => {
  let chainInstanceId = "";
  let tokenAddress = "";
  let rpc: JsonRpcProvider;
  let funder: Wallet;
  let token: Contract;
  let provider: CryptoPaymentProvider;
  let submitter: CryptoDemoSubmitter;
  let reconciliation: ProviderReconciliationService;
  let paymentsRepo: DrizzlePaymentRepository;
  let cryptoConfig: CryptoRpcConfig;
  let isolatedRpc: JsonRpcProvider;
  let isolatedConfig: CryptoRpcConfig;
  let isolatedProvider: CryptoPaymentProvider;
  let isolatedReconciliation: ProviderReconciliationService;

  async function createCheckout(
    amountUsdMinor = 2500n,
    checkoutProvider: CryptoPaymentProvider = provider,
  ) {
    const user = await pool.query<{ id: string }>(
      "insert into users(email, first_name, last_name, password_hash) values ($1,$2,$3,$4) returning id",
      [`crypto-${randomUUID()}@example.com`, "Crypto", "Tester", "hash"],
    );
    const merchant = await pool.query<{ id: string }>(
      "insert into merchants(name, slug, default_currency, status) values ($1,$2,$3,$4) returning id",
      ["Crypto Store", `crypto-store-${randomUUID()}`, "USD", "active"],
    );
    await pool.query("insert into merchant_members(merchant_id, user_id, role) values ($1,$2,$3)", [
      merchant.rows[0]!.id,
      user.rows[0]!.id,
      "owner",
    ]);
    const link = await pool.query<{ id: string; public_token: string }>(
      `insert into payment_links(
         merchant_id, reference, public_token, title, description, amount_minor, currency, status, created_by_user_id
       ) values ($1,$2,$3,$4,$5,$6,'USD','active',$7)
       returning id, public_token`,
      [
        merchant.rows[0]!.id,
        `plink_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        randomUUID().replaceAll("-", ""),
        "Crypto Invoice",
        null,
        amountUsdMinor.toString(),
        user.rows[0]!.id,
      ],
    );
    const repository = new DrizzlePaymentLinkRepository(database, checkoutProvider);
    const created = await repository.initiateCheckout(link.rows[0]!.public_token, {
      idempotencyKey: randomUUID(),
      requestFingerprint: checkoutRequestFingerprint(null),
      customerEmail: null,
    });
    if (created.outcome !== "created") throw new Error(`expected created, got ${created.outcome}`);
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
    return {
      userId: user.rows[0]!.id,
      merchantId: merchant.rows[0]!.id,
      checkout: checkout!,
      intent: intent!,
      checkoutToken: created.value.checkoutToken,
      amountUsdMinor,
    };
  }

  async function transferTokens(
    to: string,
    amount: bigint,
    options?: { rpcUrl?: string; tokenAddress?: string },
  ): Promise<string> {
    const activeRpcUrl = options?.rpcUrl ?? rpcUrl!;
    const activeTokenAddress = options?.tokenAddress ?? tokenAddress;
    // Fresh uncached provider avoids ethers nonce caches drifting across Anvil mines.
    const activeRpc = createTestRpcProvider(activeRpcUrl);
    try {
      const signer = new Wallet(ANVIL_DEV_PRIVATE_KEY, activeRpc);
      const connected = new Contract(activeTokenAddress, MOCK_USDC_ABI, signer);
      const nonce = await activeRpc.getTransactionCount(signer.address, "pending");
      const response = await connected.transfer!(to, amount, { nonce });
      const receipt = await response.wait();
      if (!receipt || receipt.status !== 1) throw new Error("transfer failed");
      return String(response.hash);
    } finally {
      await activeRpc.removeAllListeners();
    }
  }

  async function confirmPayment(
    checkoutId: string,
    paymentId: string,
    options?: {
      rpc?: JsonRpcProvider;
      reconcileService?: ProviderReconciliationService;
    },
  ) {
    await mineBlocks(options?.rpc ?? rpc, 5);
    const payment = await waitForStatus(paymentId, "succeeded", () =>
      (options?.reconcileService ?? reconciliation).reconcile(checkoutId),
    );
    expect(payment?.status).toBe("succeeded");
    return payment!;
  }

  beforeAll(async () => {
    rpc = createTestRpcProvider(rpcUrl);
    await assertLocalChain(rpc, LOCAL_CRYPTO_CHAIN_ID);

    await pool.query("drop schema if exists public cascade; create schema public");
    const migrationsDirectory = new URL("../../drizzle/", import.meta.url);
    const migrations = (await readdir(migrationsDirectory))
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort();
    for (const name of migrations) {
      const migration = await readFile(new URL(name, migrationsDirectory), "utf8");
      await pool.query(migration.replaceAll("--> statement-breakpoint", ""));
    }

    funder = new Wallet(ANVIL_DEV_PRIVATE_KEY, rpc);
    const artifact = await loadArtifact();
    const primaryDeploy = await deployMockUsdc(funder, artifact);
    tokenAddress = primaryDeploy.tokenAddress;
    chainInstanceId = primaryDeploy.chainInstanceId;
    token = primaryDeploy.contract;

    await database.insert(schema.cryptoChainDeployments).values({
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      chainInstanceId,
      tokenAddress,
      deployerAddress: normalizeAddress(funder.address),
      deploymentTxHash: primaryDeploy.deploymentTxHash,
    });

    cryptoConfig = {
      rpcUrl,
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      requestTimeoutMs: 8_000,
      tokenAddress,
      chainInstanceId,
      requiredConfirmations: 3,
      demoFundingEnabled: true,
      demoPrivateKey: ANVIL_DEV_PRIVATE_KEY,
    };
    provider = new CryptoPaymentProvider(database, cryptoConfig, PUBLIC_APP_URL);
    submitter = new CryptoDemoSubmitter(database, cryptoConfig);
    const webhooks = new ProviderWebhookService(database, provider);
    reconciliation = new ProviderReconciliationService(database, provider, webhooks);
    paymentsRepo = new DrizzlePaymentRepository(database);

    isolatedRpc = createTestRpcProvider(isolatedRpcUrl);
    await assertLocalChain(isolatedRpc, LOCAL_CRYPTO_CHAIN_ID);
    const isolatedWallet = new Wallet(ANVIL_DEV_PRIVATE_KEY, isolatedRpc);
    const isolatedDeploy = await deployMockUsdc(isolatedWallet, artifact);
    await database.insert(schema.cryptoChainDeployments).values({
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      chainInstanceId: isolatedDeploy.chainInstanceId,
      tokenAddress: isolatedDeploy.tokenAddress,
      deployerAddress: normalizeAddress(isolatedWallet.address),
      deploymentTxHash: isolatedDeploy.deploymentTxHash,
    });
    isolatedConfig = {
      rpcUrl: isolatedRpcUrl,
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      requestTimeoutMs: 8_000,
      tokenAddress: isolatedDeploy.tokenAddress,
      chainInstanceId: isolatedDeploy.chainInstanceId,
      requiredConfirmations: 3,
      demoFundingEnabled: true,
      demoPrivateKey: ANVIL_DEV_PRIVATE_KEY,
    };
    isolatedProvider = new CryptoPaymentProvider(database, isolatedConfig, PUBLIC_APP_URL);
    const isolatedWebhooks = new ProviderWebhookService(database, isolatedProvider);
    isolatedReconciliation = new ProviderReconciliationService(
      database,
      isolatedProvider,
      isolatedWebhooks,
    );
  }, 90_000);

  afterAll(async () => {
    await rpc?.removeAllListeners();
    await isolatedRpc?.removeAllListeners();
    await pool.end();
  });

  it("completes an exact local ERC-20 payment without duplicate revenue", async () => {
    const ctx = await createCheckout(2500n);
    expect(ctx.intent.amountTokenAtomic).toBe(usdMinorToTokenAtomic(2500n));

    const idempotencyKey = `crypto-send-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const submit = await submitter.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: ctx.checkoutToken,
      idempotencyKey,
    });
    expect(submit.outcome === "submitted" || submit.outcome === "already_submitted").toBe(true);
    if (submit.outcome === "rejected") throw new Error(submit.reason);

    const repeat = await submitter.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: ctx.checkoutToken,
      idempotencyKey,
    });
    expect(repeat.outcome).toBe("already_submitted");

    const payment = await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId);
    expect(payment.paymentMethod).toBe("crypto");
    expect(payment.feeStatus).toBe("not_applicable");
    expect(payment.provider).toBe("local_crypto");

    await Promise.all([
      reconciliation.reconcile(ctx.checkout.id),
      reconciliation.reconcile(ctx.checkout.id),
      reconciliation.reconcile(ctx.checkout.id),
    ]);
    const events = await database
      .select()
      .from(schema.paymentEvents)
      .where(eq(schema.paymentEvents.paymentId, ctx.checkout.paymentId));
    expect(events.filter((event) => event.newStatus === "succeeded")).toHaveLength(1);

    const detail = await paymentsRepo.detail(ctx.userId, ctx.merchantId, ctx.checkout.paymentId);
    expect(detail.value?.crypto?.confirmationState).toBe("confirmed");
    expect(detail.value?.crypto?.tokenSymbol).toBe("mUSDC");
    expect(detail.value?.crypto?.chainId).toBe(LOCAL_CRYPTO_CHAIN_ID.toString());
  }, 90_000);

  it("rejects wrong chain-instance identity without recognizing revenue", async () => {
    const ctx = await createCheckout(1200n);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await mineBlocks(rpc, 5);

    const foreign = new CryptoPaymentProvider(
      database,
      { ...cryptoConfig, chainInstanceId: "flchain_incompatible_instance_0001" },
      PUBLIC_APP_URL,
    );
    await expect(foreign.retrieveCheckout(ctx.intent.providerSessionId)).rejects.toBeInstanceOf(
      DefiniteProviderError,
    );

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
  }, 60_000);

  it("rejects wrong ERC-20 token contract transfers", async () => {
    const ctx = await createCheckout(1300n);
    const artifact = await loadArtifact();
    const otherDeploy = await deployMockUsdc(funder, artifact);
    const otherAddress = otherDeploy.tokenAddress;
    expect(otherAddress).not.toBe(tokenAddress);
    expect(otherDeploy.chainInstanceId).not.toBe(chainInstanceId);
    expect(otherDeploy.deploymentTxHash).toBeTruthy();

    const otherToken = new Contract(otherAddress, MOCK_USDC_ABI, funder);
    const tx = await otherToken.transfer!(
      ctx.intent.receivingAddress,
      ctx.intent.amountTokenAtomic,
    );
    const receipt = await tx.wait();
    expect(receipt?.status).toBe(1);
    expect(normalizeAddress(receipt?.to ?? "")).toBe(otherAddress);
    expect(await otherToken.balanceOf!(ctx.intent.receivingAddress)).toBe(
      ctx.intent.amountTokenAtomic,
    );

    await mineBlocks(rpc, 5);
    await reconciliation.reconcile(ctx.checkout.id);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).toBe("pending");
    expect(payment?.status).not.toBe("succeeded");
    const evidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.paymentId, ctx.checkout.paymentId));
    expect(evidence).toHaveLength(0);
    expect(evidence.every((row) => row.confirmationState !== "confirmed")).toBe(true);

    const end = new Date(Date.now() + 60_000);
    const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
    const metrics = await paymentsRepo.dashboard(ctx.userId, ctx.merchantId, {
      interval: { start, end },
      currency: "USD",
    });
    expect(metrics.access).toBe("authorized");
    if (metrics.access !== "authorized" || !metrics.value) throw new Error("expected metrics");
    expect(metrics.value.grossRevenueMinor).toBe("0");
  }, 60_000);

  it("executes immediate sequential deployment and transfers without stale nonce caching", async () => {
    const artifact = await loadArtifact();
    // Instant-mining isolated chain confirms in <250ms, exercising uncached sequential nonces.
    const isolatedWallet = Wallet.createRandom().connect(isolatedRpc);
    await isolatedRpc.send("anvil_setBalance", [isolatedWallet.address, toBeHex(10n ** 19n)]);
    const isolatedAltDeploy = await deployMockUsdc(isolatedWallet, artifact);
    const isolatedAltToken = new Contract(
      isolatedAltDeploy.tokenAddress,
      MOCK_USDC_ABI,
      isolatedWallet,
    );
    const recipientA = Wallet.createRandom().address;
    const recipientB = Wallet.createRandom().address;
    const firstIsolatedTx = await isolatedAltToken.transfer!(recipientA, 1_500_000n);
    const firstIsolatedReceipt = await firstIsolatedTx.wait();
    const secondIsolatedTx = await isolatedAltToken.transfer!(recipientB, 2_500_000n);
    const secondIsolatedReceipt = await secondIsolatedTx.wait();
    expect(firstIsolatedReceipt?.status).toBe(1);
    expect(secondIsolatedReceipt?.status).toBe(1);
    expect(firstIsolatedTx.nonce).toBe(1);
    expect(secondIsolatedTx.nonce).toBe(2);
    expect(await isolatedAltToken.balanceOf!(recipientA)).toBe(1_500_000n);
    expect(await isolatedAltToken.balanceOf!(recipientB)).toBe(2_500_000n);

    // Primary chain immediate deploy -> transfer -> transfer using shared funder without delays.
    const ctx = await createCheckout(1350n);
    const nonceBefore = await rpc.getTransactionCount(funder.address, "pending");
    const altDeploy = await deployMockUsdc(funder, artifact);
    const altToken = new Contract(altDeploy.tokenAddress, MOCK_USDC_ABI, funder);
    const altTx1 = await altToken.transfer!(
      ctx.intent.receivingAddress,
      ctx.intent.amountTokenAtomic,
    );
    const altReceipt1 = await altTx1.wait();
    const altTx2 = await altToken.transfer!(Wallet.createRandom().address, 500_000n);
    const altReceipt2 = await altTx2.wait();

    expect(altDeploy.tokenAddress).not.toBe(tokenAddress);
    expect(altReceipt1?.status).toBe(1);
    expect(altReceipt2?.status).toBe(1);
    expect(altTx1.nonce).toBe(nonceBefore + 1);
    expect(altTx2.nonce).toBe(nonceBefore + 2);

    await mineBlocks(rpc, 5);
    await reconciliation.reconcile(ctx.checkout.id);
    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).toBe("pending");
  }, 60_000);

  it("rejects wrong receiving address transfers", async () => {
    const ctx = await createCheckout(1400n);
    const stranger = Wallet.createRandom().address;
    await transferTokens(stranger, ctx.intent.amountTokenAtomic);
    await mineBlocks(rpc, 5);
    await reconciliation.reconcile(ctx.checkout.id);
    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
  }, 60_000);

  it("rejects underpayment and records mismatched evidence", async () => {
    const ctx = await createCheckout(1500n);
    const under = ctx.intent.amountTokenAtomic - 1n;
    const txHash = await transferTokens(ctx.intent.receivingAddress, under);
    await mineBlocks(rpc, 5);
    await reconciliation.reconcile(ctx.checkout.id);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
    const evidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(
        and(
          eq(schema.cryptoTransferEvidence.paymentId, ctx.checkout.paymentId),
          eq(schema.cryptoTransferEvidence.txHash, txHash),
        ),
      );
    expect(evidence.some((row) => row.diagnosticCode === "underpayment")).toBe(true);
    expect(evidence.every((row) => row.matchedExpectedAmount === false)).toBe(true);
  }, 60_000);

  it("marks overpayment for investigation without confirming revenue", async () => {
    const ctx = await createCheckout(1600n);
    const over = ctx.intent.amountTokenAtomic + 5_000n;
    const txHash = await transferTokens(ctx.intent.receivingAddress, over);
    await mineBlocks(rpc, 5);
    await reconciliation.reconcile(ctx.checkout.id);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
    const evidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.txHash, txHash));
    expect(evidence.some((row) => row.diagnosticCode === "overpayment")).toBe(true);
  }, 60_000);

  it("does not silently aggregate multiple partial transfers", async () => {
    const ctx = await createCheckout(1700n);
    const half = ctx.intent.amountTokenAtomic / 2n;
    await transferTokens(ctx.intent.receivingAddress, half);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic - half);
    await mineBlocks(rpc, 5);
    await reconciliation.reconcile(ctx.checkout.id);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
    const evidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.paymentId, ctx.checkout.paymentId));
    expect(evidence.length).toBeGreaterThanOrEqual(2);
    expect(evidence.every((row) => row.confirmationState === "mismatched")).toBe(true);
  }, 60_000);

  it("does not recognize revenue before required confirmations", async () => {
    const highConfirmProvider = new CryptoPaymentProvider(
      database,
      { ...cryptoConfig, requiredConfirmations: 12 },
      PUBLIC_APP_URL,
    );
    const webhooks = new ProviderWebhookService(database, highConfirmProvider);
    const highConfirmReconciliation = new ProviderReconciliationService(
      database,
      highConfirmProvider,
      webhooks,
    );
    const previousProvider = provider;
    provider = highConfirmProvider;
    const ctx = await createCheckout(1800n);
    provider = previousProvider;

    expect(ctx.intent.requiredConfirmations).toBe(12);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await mineBlocks(rpc, 2);
    await highConfirmReconciliation.reconcile(ctx.checkout.id);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
    const evidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.paymentId, ctx.checkout.paymentId));
    expect(evidence.some((row) => row.matchedExpectedAmount)).toBe(true);
    expect(evidence.every((row) => row.confirmationState !== "confirmed")).toBe(true);
  }, 60_000);

  it("rejects reverted transaction evidence", async () => {
    const ctx = await createCheckout(1900n);
    const freshRpc = createTestRpcProvider(rpcUrl!);
    try {
      const poor = Wallet.createRandom().connect(freshRpc);
      await freshRpc.send("anvil_setBalance", [poor.address, toBeHex(10n ** 18n)]);
      const data = token.interface.encodeFunctionData("transfer", [
        ctx.intent.receivingAddress,
        ctx.intent.amountTokenAtomic,
      ]);
      const response = await poor.sendTransaction({
        to: tokenAddress,
        data,
        gasLimit: 120_000n,
      });
      const receipt = await response.wait().catch((error: { receipt?: { status?: number } }) => {
        if (error.receipt) return error.receipt;
        throw error;
      });
      expect(receipt?.status).toBe(0);
      await mineBlocks(freshRpc, 5);
    } finally {
      await freshRpc.removeAllListeners();
    }

    const session = await provider.retrieveCheckout(ctx.intent.providerSessionId);
    expect(session.paymentState).toBe("unpaid");
    await reconciliation.reconcile(ctx.checkout.id);
    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
  }, 60_000);

  it("keeps revenue unchanged when duplicate transaction evidence is reprocessed", async () => {
    const ctx = await createCheckout(2000n);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId);
    await Promise.all([
      reconciliation.reconcile(ctx.checkout.id),
      reconciliation.reconcile(ctx.checkout.id),
    ]);
    const events = await database
      .select()
      .from(schema.paymentEvents)
      .where(eq(schema.paymentEvents.paymentId, ctx.checkout.paymentId));
    expect(events.filter((event) => event.newStatus === "succeeded")).toHaveLength(1);
  }, 60_000);

  it("handles concurrent reconciliation without duplicating financial updates", async () => {
    const ctx = await createCheckout(2100n);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await mineBlocks(rpc, 5);
    await Promise.all(Array.from({ length: 8 }, () => reconciliation.reconcile(ctx.checkout.id)));
    const events = await database
      .select()
      .from(schema.paymentEvents)
      .where(eq(schema.paymentEvents.paymentId, ctx.checkout.paymentId));
    expect(events.filter((event) => event.newStatus === "succeeded")).toHaveLength(1);
    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).toBe("succeeded");
  }, 60_000);

  it("does not confirm during pre-confirmation reorganization", async () => {
    const snapshotId = await isolatedRpc.send("evm_snapshot", []);
    const ctx = await createCheckout(2200n, isolatedProvider);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic, {
      rpcUrl: isolatedRpcUrl,
      tokenAddress: isolatedConfig.tokenAddress,
    });
    await isolatedReconciliation.reconcile(ctx.checkout.id);
    const before = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(before[0]?.status).not.toBe("succeeded");

    const reverted = await isolatedRpc.send("evm_revert", [snapshotId]);
    expect(reverted).toBe(true);
    await isolatedReconciliation.reconcile(ctx.checkout.id);
    const after = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(after[0]?.status).not.toBe("succeeded");
  }, 60_000);

  it("marks post-confirmation evidence invalidation for investigation without reversing revenue", async () => {
    const snapshotId = await isolatedRpc.send("evm_snapshot", []);
    const ctx = await createCheckout(2300n, isolatedProvider);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic, {
      rpcUrl: isolatedRpcUrl,
      tokenAddress: isolatedConfig.tokenAddress,
    });
    await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId, {
      rpc: isolatedRpc,
      reconcileService: isolatedReconciliation,
    });

    const reverted = await isolatedRpc.send("evm_revert", [snapshotId]);
    expect(reverted).toBe(true);
    await isolatedReconciliation.reconcile(ctx.checkout.id);

    const evidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.paymentId, ctx.checkout.paymentId));
    expect(
      evidence.some(
        (row) =>
          row.confirmationState === "investigation_required" &&
          row.diagnosticCode === "post_confirmation_reorg",
      ),
    ).toBe(true);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).toBe("succeeded");

    const detail = await paymentsRepo.detail(ctx.userId, ctx.merchantId, ctx.checkout.paymentId);
    expect(detail.value?.crypto?.confirmationState).toBe("investigation_required");
  }, 90_000);

  it("surfaces RPC unavailability and recovers after connectivity returns", async () => {
    const ctx = await createCheckout(2400n);
    const offline = new CryptoPaymentProvider(
      database,
      { ...cryptoConfig, rpcUrl: "http://127.0.0.1:1" },
      PUBLIC_APP_URL,
    );
    await expect(offline.retrieveCheckout(ctx.intent.providerSessionId)).rejects.toThrow();

    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId);
  }, 60_000);

  it("reconciles late exact payment after local checkout expiration", async () => {
    const ctx = await createCheckout(2500n);
    const expiredAt = new Date(ctx.checkout.createdAt.getTime() + 1);
    await database
      .update(schema.cryptoPaymentIntents)
      .set({ expiresAt: expiredAt })
      .where(eq(schema.cryptoPaymentIntents.id, ctx.intent.id));
    await database
      .update(schema.checkoutSessions)
      .set({ expiresAt: expiredAt, status: "expired" })
      .where(eq(schema.checkoutSessions.id, ctx.checkout.id));

    const rejected = await submitter.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: ctx.checkoutToken,
      idempotencyKey: `late-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    });
    expect(rejected.outcome).toBe("rejected");
    if (rejected.outcome === "rejected") {
      expect(rejected.reason).toBe("checkout_expired");
    }

    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId);
  }, 60_000);

  it("isolates merchants and providers for payment detail access", async () => {
    const ctx = await createCheckout(2600n);
    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId);

    const otherUser = await pool.query<{ id: string }>(
      "insert into users(email, first_name, last_name, password_hash) values ($1,$2,$3,$4) returning id",
      [`other-${randomUUID()}@example.com`, "Other", "Merchant", "hash"],
    );
    const otherMerchant = await pool.query<{ id: string }>(
      "insert into merchants(name, slug, default_currency, status) values ($1,$2,$3,$4) returning id",
      ["Other Store", `other-store-${randomUUID()}`, "USD", "active"],
    );
    await pool.query("insert into merchant_members(merchant_id, user_id, role) values ($1,$2,$3)", [
      otherMerchant.rows[0]!.id,
      otherUser.rows[0]!.id,
      "owner",
    ]);

    const denied = await paymentsRepo.detail(
      otherUser.rows[0]!.id,
      otherMerchant.rows[0]!.id,
      ctx.checkout.paymentId,
    );
    expect(denied.value).toBeUndefined();

    const foreignSession = await provider.retrieveCheckout(ctx.intent.providerSessionId);
    expect(foreignSession.sessionId.startsWith("cs_crypto_")).toBe(true);
    expect(ctx.intent.providerSessionId.startsWith("cs_sim_")).toBe(false);
  }, 60_000);

  it("rejects unauthorized demo signer configuration at submission time", async () => {
    const ctx = await createCheckout(2700n);
    const rogue = new CryptoDemoSubmitter(database, {
      ...cryptoConfig,
      demoPrivateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    });
    const result = await rogue.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: ctx.checkoutToken,
      idempotencyKey: `rogue-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    });
    expect(result).toEqual({ outcome: "rejected", reason: "unauthorized_demo_signer" });
  }, 30_000);

  it("coordinates concurrent demo submissions without duplicate transfers", async () => {
    const ctx = await createCheckout(2800n);
    const idempotencyKey = `race-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        submitter.sendTestTokens({
          providerSessionId: ctx.intent.providerSessionId,
          checkoutToken: ctx.checkoutToken,
          idempotencyKey,
        }),
      ),
    );
    const accepted = results.filter(
      (result) => result.outcome === "submitted" || result.outcome === "already_submitted",
    );
    const blocked = results.filter(
      (result) =>
        result.outcome === "rejected" &&
        (result.reason === "submission_in_progress" ||
          result.reason === "ambiguous_prior_submission" ||
          result.reason === "broadcast_failed"),
    );
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    expect(accepted.length + blocked.length).toBe(4);

    const submissions = await database
      .select()
      .from(schema.cryptoSubmissionIntents)
      .where(eq(schema.cryptoSubmissionIntents.paymentIntentId, ctx.intent.id));
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.txHash).toBeTruthy();

    const balance = await token.balanceOf!(ctx.intent.receivingAddress);
    expect(balance).toBe(ctx.intent.amountTokenAtomic);

    await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId);
  }, 90_000);

  it("rejects capability mismatches and never trusts client amount overrides", async () => {
    const ctx = await createCheckout(2900n);
    const mismatched = await submitter.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: "0".repeat(32),
      idempotencyKey: `cap-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    });
    expect(mismatched).toEqual({ outcome: "rejected", reason: "capability_mismatch" });

    const before = await database
      .select()
      .from(schema.cryptoPaymentIntents)
      .where(eq(schema.cryptoPaymentIntents.id, ctx.intent.id))
      .limit(1);
    expect(before[0]?.amountTokenAtomic).toBe(usdMinorToTokenAtomic(2900n));
    expect(before[0]?.receivingAddress).toBe(ctx.intent.receivingAddress);
  }, 30_000);

  it("preserves submission identity across restart-style recovery reads", async () => {
    const ctx = await createCheckout(3000n);
    const idempotencyKey = `recover-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const first = await submitter.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: ctx.checkoutToken,
      idempotencyKey,
    });
    expect(first.outcome === "submitted" || first.outcome === "already_submitted").toBe(true);
    if (first.outcome === "rejected") throw new Error(first.reason);

    const restarted = new CryptoDemoSubmitter(database, cryptoConfig);
    const second = await restarted.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: ctx.checkoutToken,
      idempotencyKey,
    });
    expect(second.outcome).toBe("already_submitted");
    if (second.outcome === "rejected") throw new Error(second.reason);
    expect(second.txHash).toBe(first.txHash);
  }, 60_000);

  it("rejects wrong chain ID RPC configuration", async () => {
    const wrongChain = createTestRpcProvider(rpcUrl!, 1);
    try {
      await expect(assertLocalChain(wrongChain, 1n)).rejects.toThrow(/local Anvil chain ID/i);
    } finally {
      await wrongChain.removeAllListeners();
    }
  }, 15_000);

  it("registers distinct identities for same-genesis independent deployments", async () => {
    const primaryGenesis = await rpc.getBlock(0);
    const isolatedGenesis = await isolatedRpc.getBlock(0);
    if (!primaryGenesis?.hash || !isolatedGenesis?.hash) {
      throw new Error("missing genesis");
    }

    // Independent deployments always receive distinct immutable on-chain identities.
    expect(isolatedConfig.chainInstanceId).not.toBe(chainInstanceId);

    // CREATE addresses depend only on deployer + nonce. Independent chains that deploy with
    // the same Anvil account and nonce therefore share a token address while remaining
    // distinguishable by deploymentIdentity. Do not require addresses to differ.
    const canonicalCreateAddress = getCreateAddress({
      from: normalizeAddress(funder.address),
      nonce: 0,
    });
    const primaryIsNonceZeroCreate = tokenAddress === canonicalCreateAddress;
    const isolatedIsNonceZeroCreate = isolatedConfig.tokenAddress === canonicalCreateAddress;
    if (primaryIsNonceZeroCreate && isolatedIsNonceZeroCreate) {
      expect(isolatedConfig.tokenAddress).toBe(tokenAddress);
      expect(isolatedConfig.chainInstanceId).not.toBe(chainInstanceId);
    }

    // When CI-equivalent Anvils share a genesis hash, identity isolation must still hold
    // even if the CREATE addresses also collide.
    if (primaryGenesis.hash === isolatedGenesis.hash) {
      expect(isolatedConfig.chainInstanceId).not.toBe(chainInstanceId);
      if (isolatedConfig.tokenAddress === tokenAddress) {
        const colliding = await database
          .select()
          .from(schema.cryptoChainDeployments)
          .where(eq(schema.cryptoChainDeployments.tokenAddress, tokenAddress));
        expect(colliding.length).toBeGreaterThanOrEqual(2);
        expect(new Set(colliding.map((row) => row.chainInstanceId)).size).toBe(colliding.length);
      }
    }

    // Deterministic same-genesis case on one chain: two controlled deployments share genesis
    // and chain id, yet receive distinct identities and both register in PostgreSQL.
    const artifact = await loadArtifact();
    const twin = await deployMockUsdc(funder, artifact);
    expect(twin.chainInstanceId).not.toBe(chainInstanceId);
    expect(twin.tokenAddress).not.toBe(tokenAddress);
    await database.insert(schema.cryptoChainDeployments).values({
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      chainInstanceId: twin.chainInstanceId,
      tokenAddress: twin.tokenAddress,
      deployerAddress: normalizeAddress(funder.address),
      deploymentTxHash: twin.deploymentTxHash,
    });

    const deployments = await database.select().from(schema.cryptoChainDeployments);
    expect(deployments.length).toBeGreaterThanOrEqual(3);
    expect(new Set(deployments.map((row) => row.chainInstanceId)).size).toBe(deployments.length);

    const primaryRow = deployments.find((row) => row.chainInstanceId === chainInstanceId);
    const isolatedRow = deployments.find(
      (row) => row.chainInstanceId === isolatedConfig.chainInstanceId,
    );
    expect(primaryRow).toBeDefined();
    expect(isolatedRow).toBeDefined();
    expect(primaryRow!.tokenAddress).toBe(tokenAddress);
    expect(isolatedRow!.tokenAddress).toBe(isolatedConfig.tokenAddress);
    expect(primaryRow!.chainInstanceId).not.toBe(isolatedRow!.chainInstanceId);

    const onChainPrimary = await readOnChainChainInstanceId(rpc, tokenAddress);
    const onChainTwin = await readOnChainChainInstanceId(rpc, twin.tokenAddress);
    const onChainIsolated = await readOnChainChainInstanceId(
      isolatedRpc,
      isolatedConfig.tokenAddress,
    );
    expect(onChainPrimary).toBe(chainInstanceId);
    expect(onChainTwin).toBe(twin.chainInstanceId);
    expect(onChainIsolated).toBe(isolatedConfig.chainInstanceId);
    expect(onChainPrimary).not.toBe(onChainTwin);
    expect(onChainPrimary).not.toBe(onChainIsolated);
  }, 60_000);

  it("preserves on-chain identity across ordinary process restart", async () => {
    const restarted = new CryptoPaymentProvider(database, cryptoConfig, PUBLIC_APP_URL);
    const restartedSubmitter = new CryptoDemoSubmitter(database, cryptoConfig);
    const onChain = await readOnChainChainInstanceId(rpc, tokenAddress);
    expect(onChain).toBe(chainInstanceId);

    const ctx = await createCheckout(3050n, restarted);
    expect(ctx.intent.chainInstanceId).toBe(chainInstanceId);
    const submit = await restartedSubmitter.sendTestTokens({
      providerSessionId: ctx.intent.providerSessionId,
      checkoutToken: ctx.checkoutToken,
      idempotencyKey: `restart-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    });
    expect(submit.outcome === "submitted" || submit.outcome === "already_submitted").toBe(true);
  }, 60_000);

  it("fails closed after blockchain reset removes identity evidence", async () => {
    const identityBefore = await readOnChainChainInstanceId(
      isolatedRpc,
      isolatedConfig.tokenAddress,
    );
    expect(identityBefore).toBe(isolatedConfig.chainInstanceId);

    const ctx = await createCheckout(3100n);
    expect(ctx.intent.chainInstanceId).toBe(chainInstanceId);
    await expect(
      isolatedProvider.retrieveCheckout(ctx.intent.providerSessionId),
    ).rejects.toBeInstanceOf(DefiniteProviderError);

    const isolatedCtx = await createCheckout(3110n, isolatedProvider);
    expect(isolatedCtx.intent.chainInstanceId).toBe(isolatedConfig.chainInstanceId);

    // Destructive reset clears contract state on the isolated instance only.
    await isolatedRpc.send("anvil_reset", []);
    await expect(
      readOnChainChainInstanceId(isolatedRpc, isolatedConfig.tokenAddress),
    ).rejects.toThrow();
    await expect(
      isolatedProvider.retrieveCheckout(isolatedCtx.intent.providerSessionId),
    ).rejects.toBeInstanceOf(DefiniteProviderError);

    const [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, isolatedCtx.checkout.paymentId))
      .limit(1);
    expect(payment?.status).not.toBe("succeeded");
    expect(payment?.id).toBe(isolatedCtx.checkout.paymentId);

    // Primary chain identity and historical payments remain intact.
    expect(await readOnChainChainInstanceId(rpc, tokenAddress)).toBe(chainInstanceId);
    const [primaryPayment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(primaryPayment?.status).not.toBe("succeeded");
  }, 120_000);

  it("does not correlate payments across instances with reused token addresses or tx hashes", async () => {
    const artifact = await loadArtifact();
    // Re-deploy on isolated chain after prior reset so the suite has a live isolated token again.
    const isolatedWallet = new Wallet(ANVIL_DEV_PRIVATE_KEY, isolatedRpc);
    const redeploy = await deployMockUsdc(isolatedWallet, artifact);
    await database.insert(schema.cryptoChainDeployments).values({
      chainId: LOCAL_CRYPTO_CHAIN_ID,
      chainInstanceId: redeploy.chainInstanceId,
      tokenAddress: redeploy.tokenAddress,
      deployerAddress: normalizeAddress(isolatedWallet.address),
      deploymentTxHash: redeploy.deploymentTxHash,
    });
    isolatedConfig = {
      ...isolatedConfig,
      tokenAddress: redeploy.tokenAddress,
      chainInstanceId: redeploy.chainInstanceId,
    };
    isolatedProvider = new CryptoPaymentProvider(database, isolatedConfig, PUBLIC_APP_URL);
    const isolatedWebhooks = new ProviderWebhookService(database, isolatedProvider);
    isolatedReconciliation = new ProviderReconciliationService(
      database,
      isolatedProvider,
      isolatedWebhooks,
    );

    const primaryCtx = await createCheckout(3120n);
    await transferTokens(primaryCtx.intent.receivingAddress, primaryCtx.intent.amountTokenAtomic);
    await confirmPayment(primaryCtx.checkout.id, primaryCtx.checkout.paymentId);

    const isolatedCtx = await createCheckout(3130n, isolatedProvider);
    await transferTokens(
      isolatedCtx.intent.receivingAddress,
      isolatedCtx.intent.amountTokenAtomic,
      {
        rpcUrl: isolatedRpcUrl,
        tokenAddress: isolatedConfig.tokenAddress,
      },
    );
    await confirmPayment(isolatedCtx.checkout.id, isolatedCtx.checkout.paymentId, {
      rpc: isolatedRpc,
      reconcileService: isolatedReconciliation,
    });

    expect(primaryCtx.intent.chainInstanceId).not.toBe(isolatedCtx.intent.chainInstanceId);
    const primaryEvidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.paymentId, primaryCtx.checkout.paymentId));
    const isolatedEvidence = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.paymentId, isolatedCtx.checkout.paymentId));
    expect(primaryEvidence[0]?.chainInstanceId).toBe(chainInstanceId);
    expect(isolatedEvidence[0]?.chainInstanceId).toBe(isolatedConfig.chainInstanceId);
    expect(primaryEvidence[0]?.chainInstanceId).not.toBe(isolatedEvidence[0]?.chainInstanceId);
  }, 120_000);

  it("fails safely when trusted deployment registration or identity evidence is missing", async () => {
    const orphanConfig = {
      ...cryptoConfig,
      chainInstanceId: `flchain_${"ab".repeat(32)}`,
      tokenAddress,
    };
    const orphan = new CryptoPaymentProvider(database, orphanConfig, PUBLIC_APP_URL);
    await expect(
      orphan.createCheckout(
        {
          checkoutSessionId: randomUUID(),
          checkoutToken: randomUUID().replaceAll("-", ""),
          paymentId: randomUUID(),
          merchantId: randomUUID(),
          title: "Missing deployment",
          amountMinor: 100n,
          currency: "USD",
          customerEmail: null,
          expiresAt: new Date(Date.now() + 60_000),
        },
        randomUUID(),
      ),
    ).rejects.toBeInstanceOf(DefiniteProviderError);

    const wrongIdentity = {
      ...cryptoConfig,
      chainInstanceId: `flchain_${"cd".repeat(32)}`,
    };
    const mismatched = new CryptoPaymentProvider(database, wrongIdentity, PUBLIC_APP_URL);
    await expect(
      mismatched.createCheckout(
        {
          checkoutSessionId: randomUUID(),
          checkoutToken: randomUUID().replaceAll("-", ""),
          paymentId: randomUUID(),
          merchantId: randomUUID(),
          title: "Wrong identity",
          amountMinor: 100n,
          currency: "USD",
          customerEmail: null,
          expiresAt: new Date(Date.now() + 60_000),
        },
        randomUUID(),
      ),
    ).rejects.toBeInstanceOf(DefiniteProviderError);
  }, 30_000);

  it("keeps pending crypto payments out of dashboard revenue totals", async () => {
    const ctx = await createCheckout(3200n);
    const end = new Date();
    const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
    const metrics = await paymentsRepo.dashboard(ctx.userId, ctx.merchantId, {
      interval: { start, end },
      currency: "USD",
    });
    expect(metrics.access).toBe("authorized");
    if (metrics.access !== "authorized" || !metrics.value) throw new Error("expected metrics");
    expect(metrics.value.grossRevenueMinor).toBe("0");

    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await confirmPayment(ctx.checkout.id, ctx.checkout.paymentId);
    const after = await paymentsRepo.dashboard(ctx.userId, ctx.merchantId, {
      interval: { start, end: new Date(end.getTime() + 60_000) },
      currency: "USD",
    });
    expect(after.value?.grossRevenueMinor).toBe("3200");
  }, 90_000);

  it("reconciles pending crypto payments even after earlier unpaid reconciliation sweeps", async () => {
    const ctx = await createCheckout(15_000n);
    const [operation] = await database
      .select()
      .from(schema.paymentProviderSessions)
      .where(eq(schema.paymentProviderSessions.checkoutSessionId, ctx.checkout.id))
      .limit(1);
    expect(operation).toBeDefined();

    // First sweep runs while unpaid (exact reproduction of pre-payment BullMQ sweep).
    const beforePayStatus = await reconciliation.reconcile(ctx.checkout.id);
    expect(beforePayStatus).toBe("created");

    // Also simulate a legacy processed manual.reconciliation marker on webhook_events.
    await database
      .insert(schema.webhookEvents)
      .values({
        provider: "local_crypto",
        providerEventId: `reconcile_${operation!.id.replaceAll("-", "")}`,
        eventType: "manual.reconciliation",
        providerObjectId: ctx.intent.providerSessionId,
        outcome: "processed",
        processedAt: new Date(),
      })
      .onConflictDoNothing();

    // Transfer exact amount and confirm on-chain.
    const txHash = await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await mineBlocks(rpc, 4);

    // First confirm evidence directly via retrieveCheckout while payment is still pending.
    const retrieved = await provider.retrieveCheckout(ctx.intent.providerSessionId);
    expect(retrieved.paymentState).toBe("paid");
    const [pendingBeforeReconcile] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(pendingBeforeReconcile?.status).toBe("pending");

    // Reconciling already-confirmed evidence with a pending payment transitions cleanly to succeeded.
    const reconciledStatus = await reconciliation.reconcile(ctx.checkout.id);
    expect(reconciledStatus).toBe("created");

    const [settled] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(settled?.status).toBe("succeeded");
    expect(settled?.succeededAt).not.toBeNull();
    expect(settled?.feeMinor).toBe(0n);
    expect(settled?.feeStatus).toBe("not_applicable");

    const [evidence] = await database
      .select()
      .from(schema.cryptoTransferEvidence)
      .where(eq(schema.cryptoTransferEvidence.paymentId, ctx.checkout.paymentId))
      .limit(1);
    expect(evidence?.confirmationState).toBe("confirmed");
    expect(evidence?.txHash).toBe(txHash);

    // Repeated reconciliation must never duplicate succeeded events or revenue.
    await reconciliation.reconcile(ctx.checkout.id);
    await reconciliation.reconcile(ctx.checkout.id);
    const succeededEvents = await database
      .select()
      .from(schema.paymentEvents)
      .where(
        and(
          eq(schema.paymentEvents.paymentId, ctx.checkout.paymentId),
          eq(schema.paymentEvents.newStatus, "succeeded"),
        ),
      );
    expect(succeededEvents).toHaveLength(1);

    const end = new Date(Date.now() + 60_000);
    const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
    const metrics = await paymentsRepo.dashboard(ctx.userId, ctx.merchantId, {
      interval: { start, end },
      currency: "USD",
    });
    expect(metrics.value?.grossRevenueMinor).toBe("15000");
    expect(metrics.value?.netRevenueMinor).toBe("15000");
    expect(metrics.value?.successfulPayments).toBe(1);
    expect(metrics.value?.pendingPayments).toBe(0);
  }, 90_000);

  it("transitions from insufficient confirmations to succeeded without blocking later sweeps", async () => {
    const highConfirmProvider = new CryptoPaymentProvider(
      database,
      { ...cryptoConfig, requiredConfirmations: 12 },
      PUBLIC_APP_URL,
    );
    const highWebhooks = new ProviderWebhookService(database, highConfirmProvider);
    const highRecon = new ProviderReconciliationService(
      database,
      highConfirmProvider,
      highWebhooks,
    );
    const savedProvider = provider;
    provider = highConfirmProvider;
    const ctx = await createCheckout(4100n);
    provider = savedProvider;

    await transferTokens(ctx.intent.receivingAddress, ctx.intent.amountTokenAtomic);
    await mineBlocks(rpc, 2);
    // Sweep runs while confirmations are still below the 12-block threshold.
    await highRecon.reconcile(ctx.checkout.id);
    const [early] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(early?.status).toBe("pending");

    await mineBlocks(rpc, 12);
    await highRecon.reconcile(ctx.checkout.id);
    const [confirmed] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, ctx.checkout.paymentId))
      .limit(1);
    expect(confirmed?.status).toBe("succeeded");
  }, 60_000);

  it("isolates historical incompatible chain intents during sweep so valid payments still settle", async () => {
    // Prevent stale recoverable rows from earlier tests from occupying batch slots.
    await pool.query("update payment_provider_sessions set updated_at = now()");

    const historical = await createCheckout(5100n);
    const valid = await createCheckout(5200n);
    await pool.query(
      `update crypto_payment_intents
       set chain_instance_id = 'flchain_historical_incompatible_intent_0001'
       where id = $1`,
      [historical.intent.id],
    );
    await pool.query(
      `update payment_provider_sessions
       set updated_at = now() - interval '2 hours'
       where checkout_session_id = $1`,
      [historical.checkout.id],
    );
    await pool.query(
      `update payment_provider_sessions
       set updated_at = now() - interval '1 hour'
       where checkout_session_id = $1`,
      [valid.checkout.id],
    );

    // Pre-sweep while valid is still unpaid.
    const discovery = new JobDiscoveryService(database, "local_crypto");
    const handlers = new PaymentJobHandlers({
      database,
      discovery,
      reconciliation,
      logger: createLogger("silent"),
      defaultBatchSize: 10,
    });
    await handlers.process({
      id: "sweep-before-transfer",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 10 },
      attemptsMade: 0,
    } as never);

    // Pay the valid checkout and confirm on-chain.
    await transferTokens(valid.intent.receivingAddress, valid.intent.amountTokenAtomic);
    await mineBlocks(rpc, 4);

    // Sweep processes the failing historical intent first, catches its error, and still settles valid.
    const result = await handlers.process({
      id: "sweep-after-transfer",
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 10 },
      attemptsMade: 0,
    } as never);
    expect((result.outcomes as string[]).includes("error")).toBe(true);

    const [historicalPayment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, historical.checkout.paymentId))
      .limit(1);
    const [validPayment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, valid.checkout.paymentId))
      .limit(1);
    expect(historicalPayment?.status).toBe("pending");
    expect(validPayment?.status).toBe("succeeded");
  }, 90_000);

  it("blocks duplicate demo submissions across different idempotency keys and reconciles via HTTP routes", async () => {
    const ctx = await createCheckout(6300n);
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

    // Concurrent calls with distinct idempotency keys must broadcast only once.
    const [firstResp, secondResp] = await Promise.all([
      request(app)
        .post(`/api/v1/public/crypto/checkout/${ctx.intent.providerSessionId}/send-test-tokens`)
        .set("Origin", PUBLIC_APP_URL)
        .set("Idempotency-Key", `first-${randomUUID().replaceAll("-", "").slice(0, 16)}`)
        .send({ checkoutToken: ctx.checkoutToken }),
      request(app)
        .post(`/api/v1/public/crypto/checkout/${ctx.intent.providerSessionId}/send-test-tokens`)
        .set("Origin", PUBLIC_APP_URL)
        .set("Idempotency-Key", `second-${randomUUID().replaceAll("-", "").slice(0, 16)}`)
        .send({ checkoutToken: ctx.checkoutToken }),
    ]);
    const statuses = [firstResp.status, secondResp.status].sort((a, b) => a - b);
    expect(statuses).toEqual([202, 409]);

    // Subsequent sequential call with yet another key must also return 409.
    const thirdResp = await request(app)
      .post(`/api/v1/public/crypto/checkout/${ctx.intent.providerSessionId}/send-test-tokens`)
      .set("Origin", PUBLIC_APP_URL)
      .set("Idempotency-Key", `third-${randomUUID().replaceAll("-", "").slice(0, 16)}`)
      .send({ checkoutToken: ctx.checkoutToken });
    expect(thirdResp.status).toBe(409);

    expect(await token.balanceOf!(ctx.intent.receivingAddress)).toBe(ctx.intent.amountTokenAtomic);

    await mineBlocks(rpc, 4);

    // Public refresh transitions pending -> succeeded and returns authoritative state.
    const refreshResp = await request(app)
      .post(`/api/v1/public/crypto/checkout/${ctx.intent.providerSessionId}/refresh`)
      .set("Origin", PUBLIC_APP_URL)
      .send({});
    expect(refreshResp.status).toBe(200);
    expect(refreshResp.body.status).toBe("succeeded");
    expect(refreshResp.body.providerStatus).toBe("created");

    const sessionResp = await request(app)
      .get(`/api/v1/public/crypto/checkout/${ctx.intent.providerSessionId}`)
      .set("Origin", PUBLIC_APP_URL);
    expect(sessionResp.status).toBe(200);
    expect(sessionResp.body.paymentStatus).toBe("succeeded");
    expect(sessionResp.body.fundingSubmitted).toBe(true);
    expect(sessionResp.body.confirmationState).toBe("confirmed");
  }, 90_000);
});
