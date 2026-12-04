import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { csrfSync } from "csrf-sync";
import { drizzle } from "drizzle-orm/node-postgres";
import session from "express-session";
import pg from "pg";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import * as schema from "../db/schema.js";
import { createLogger } from "../logger.js";
import { sessionCookieName, sessionCookieOptions } from "../modules/auth/cookies.js";
import { hashPassword } from "../modules/auth/password.js";
import { LoginRateLimiter, PasswordChangeRateLimiter } from "../modules/auth/rate-limit.js";
import { configureAuthRoutes } from "../modules/auth/routes.js";
import { BoundedRedisSessionStore } from "../modules/auth/session-store.js";
import { DrizzleCustomerRepository } from "../modules/customers/repository.js";
import { configureCustomerRoutes } from "../modules/customers/routes.js";
import { DrizzleMerchantRepository } from "../modules/merchants/repository.js";
import { configureMerchantRoutes } from "../modules/merchants/routes.js";
import {
  ANVIL_DEV_ADDRESS,
  LOCAL_CRYPTO_CHAIN_ID,
  LOCAL_CRYPTO_NETWORK_NAME,
  LOCAL_CRYPTO_TOKEN_DECIMALS,
  LOCAL_CRYPTO_TOKEN_NAME,
  LOCAL_CRYPTO_TOKEN_SYMBOL,
} from "../modules/payment-providers/crypto/constants.js";
import { ProviderRegistry } from "../modules/payment-providers/registry.js";
import { LocalPaymentSimulator } from "../modules/payment-providers/simulator/provider.js";
import { DrizzlePaymentRepository } from "../modules/payments/repository.js";
import { configurePaymentRoutes } from "../modules/payments/routes.js";
import { DrizzleAuthRepository } from "../modules/users/repository.js";
import { assertIsolatedIntegrationTargets } from "../testing/integration-safety.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
if (!databaseUrl || !redisUrl) {
  throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required for integration tests");
}

assertIsolatedIntegrationTargets(databaseUrl, redisUrl);

const ORIGIN = "http://localhost:4173";
const SECRET = "test-session-secret-with-at-least-32-characters";
const FAKE_STRIPE_SECRET = "sk_test_fake_secret_never_expose_12345";
const FAKE_CRYPTO_RPC = "http://anvil-secret-internal:8545";

const pool = new pg.Pool({ connectionString: databaseUrl });
const redis = createClient({ url: redisUrl });
const database = drizzle(pool, { schema });

let baseUrl = "";
let closeServer: (() => Promise<void>) | undefined;

class CookieAgent {
  private cookieHeader = "";

  async request(
    path: string,
    init: RequestInit & { origin?: string | null } = {},
  ): Promise<{ status: number; json: unknown; headers: Headers }> {
    const headers = new Headers(init.headers);
    if (this.cookieHeader) headers.set("cookie", this.cookieHeader);
    if (init.origin !== null && init.origin !== undefined) {
      headers.set("origin", init.origin);
    }
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      redirect: "manual",
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) {
      const pair = setCookie.split(";")[0]?.trim() ?? "";
      if (
        pair.endsWith("=") ||
        setCookie.includes("Max-Age=0") ||
        setCookie.includes("Expires=Thu, 01 Jan 1970")
      ) {
        this.cookieHeader = "";
      } else if (pair) {
        this.cookieHeader = pair;
      }
    }
    let body: unknown = null;
    const text = await response.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, json: body, headers: response.headers };
  }

  async csrf(): Promise<string> {
    const res = await this.request("/api/v1/auth/csrf");
    expect(res.status).toBe(200);
    return (res.json as { csrfToken: string }).csrfToken;
  }

  async login(email: string, password: string): Promise<number> {
    const token = await this.csrf();
    const res = await this.request("/api/v1/auth/login", {
      method: "POST",
      origin: ORIGIN,
      headers: {
        "content-type": "application/json",
        "x-csrf-token": token,
      },
      body: JSON.stringify({ email, password }),
    });
    return res.status;
  }
}

async function createUser(
  email: string,
  firstName: string,
  lastName: string,
  password = "InitialPassword123!",
): Promise<string> {
  const passwordHash = await hashPassword(password);
  const res = await pool.query<{ id: string }>(
    `insert into users(email, first_name, last_name, password_hash)
     values ($1, $2, $3, $4) returning id`,
    [email, firstName, lastName, passwordHash],
  );
  return res.rows[0]!.id;
}

async function createMerchant(
  name: string,
  status: "active" | "suspended" = "active",
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `insert into merchants(name, slug, default_currency, status)
     values ($1, $2, 'USD', $3) returning id`,
    [name, `m-${randomUUID().slice(0, 12)}`, status],
  );
  return res.rows[0]!.id;
}

async function addMember(
  merchantId: string,
  userId: string,
  role: "owner" | "admin" | "viewer",
): Promise<void> {
  await pool.query(`insert into merchant_members(merchant_id, user_id, role) values ($1, $2, $3)`, [
    merchantId,
    userId,
    role,
  ]);
}

describe("merchant features integration (Crypto, Customers, Settings)", () => {
  beforeAll(async () => {
    await redis.connect();
    await redis.flushDb();

    await pool.query("drop schema if exists public cascade; create schema public");
    const migrationsDirectory = new URL("../../drizzle/", import.meta.url);
    const migrations = (await readdir(migrationsDirectory))
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort();
    for (const name of migrations) {
      const migration = await readFile(new URL(name, migrationsDirectory), "utf8");
      await pool.query(migration.replaceAll("--> statement-breakpoint", ""));
    }

    const logger = createLogger("silent");
    const authRepository = new DrizzleAuthRepository(database);
    const merchantRepository = new DrizzleMerchantRepository(database);
    const paymentRepository = new DrizzlePaymentRepository(database);
    const customerRepository = new DrizzleCustomerRepository(database);
    const sessionStore = new BoundedRedisSessionStore(
      redis,
      "flowledger:test-session:",
      60 * 60 * 1_000,
      2_000,
    );
    const csrf = csrfSync();
    const allowedOrigins = new Set([ORIGIN]);
    const loginRateLimiter = new LoginRateLimiter(redis, SECRET, 60_000, 20, 2_000);
    const passwordChangeRateLimiter = new PasswordChangeRateLimiter(
      redis,
      SECRET,
      60_000,
      5,
      2_000,
    );
    const simulator = new LocalPaymentSimulator(database, {
      publicAppUrl: ORIGIN,
      webhookSecret: "test-simulator-webhook-secret-1234567890",
      webhookToleranceSeconds: 300,
    });
    const providerRegistry = new ProviderRegistry({
      defaultProviderId: "local_simulator",
      providers: [{ provider: simulator }],
      unavailableReasons: {
        stripe_test: "stripe_credentials_unconfigured",
        local_crypto: "crypto_rpc_unconfigured",
      },
    });

    const app = createApp({
      readiness: {
        postgres: async () => {
          await pool.query("select 1");
        },
        redis: async () => {
          await redis.ping();
        },
      },
      logger,
      corsOrigins: [ORIGIN],
      configureRoutes: (router) => {
        router.use(
          session({
            name: sessionCookieName,
            secret: SECRET,
            store: sessionStore,
            resave: false,
            saveUninitialized: false,
            rolling: true,
            cookie: sessionCookieOptions(false, 60 * 60 * 1_000),
          }),
        );
        configureAuthRoutes(router, {
          repository: authRepository,
          rateLimiter: loginRateLimiter,
          passwordChangeRateLimiter,
          revokeUserSessions: (userId) => sessionStore.revokeUserSessions(userId),
          csrf,
          allowedOrigins,
          secureCookies: false,
        });
        configureMerchantRoutes(router, merchantRepository, {
          csrf,
          allowedOrigins,
          paymentConfig: {
            providerRegistry,
            cryptoRequiredConfirmations: 3,
            cryptoDemoFundingEnabled: false,
          },
        });
        configurePaymentRoutes(router, paymentRepository, () => new Date(), {
          sandbox: true,
          networkName: LOCAL_CRYPTO_NETWORK_NAME,
          chainId: LOCAL_CRYPTO_CHAIN_ID.toString(),
          tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
          tokenName: LOCAL_CRYPTO_TOKEN_NAME,
          tokenDecimals: LOCAL_CRYPTO_TOKEN_DECIMALS,
          configured: false,
          activeCheckoutProvider: false,
          requiredConfirmations: 3,
          demoFundingEnabled: false,
          activeChainInstanceId: null,
          tokenAddress: null,
          disclosure:
            "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.",
        });
        configureCustomerRoutes(router, customerRepository);
      },
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    await redis.flushDb();
    await redis.quit();
    await pool.end();
  });

  it("aggregates crypto payments without duplicating amounts across multiple evidence rows, handles missing evidence & seeded records, and enforces merchant isolation", async () => {
    const ownerA = await createUser("crypto-a@example.com", "Alice", "Owner");
    const ownerB = await createUser("crypto-b@example.com", "Bob", "Owner");
    const merchantA = await createMerchant("Crypto Alpha");
    const merchantB = await createMerchant("Crypto Beta");
    const suspendedMerchant = await createMerchant("Crypto Suspended", "suspended");
    await addMember(merchantA, ownerA, "owner");
    await addMember(merchantB, ownerB, "owner");
    await addMember(suspendedMerchant, ownerA, "owner");

    const tokenAddress = `0x${"a".repeat(40)}`;
    const chainInstanceId = "flchain_test_crypto_overview_1";
    const deployment = await pool.query<{ id: string }>(
      `insert into crypto_chain_deployments(chain_id, chain_instance_id, token_address, deployer_address)
       values (31337, $1, $2, $3) returning id`,
      [chainInstanceId, tokenAddress, ANVIL_DEV_ADDRESS],
    );
    const deploymentId = deployment.rows[0]!.id;

    // Helper to create blockchain-backed payment + link + checkout + provider session + intent
    async function createBlockchainPayment(opts: {
      merchantId: string;
      createdBy: string;
      amountMinor: string;
      status: "pending" | "processing" | "succeeded";
      providerSessionStatus?: "created" | "reconciliation_required";
      receivingSuffix: string;
      email?: string | null;
    }) {
      const link = await pool.query<{ id: string }>(
        `insert into payment_links(merchant_id, reference, public_token, title, amount_minor, currency, created_by_user_id)
         values ($1, $2, $3, 'Crypto item', $4, 'USD', $5) returning id`,
        [
          opts.merchantId,
          `plink_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          randomUUID().replaceAll("-", "").slice(0, 32),
          opts.amountMinor,
          opts.createdBy,
        ],
      );
      const now = new Date("2026-12-02T12:00:00Z");
      const payment = await pool.query<{ id: string }>(
        `insert into payments(merchant_id, reference, amount_minor, fee_minor, fee_status, currency, status, payment_method, provider, customer_email, created_at, updated_at, succeeded_at)
         values ($1, $2, $3, 0, 'not_applicable', 'USD', $4, 'crypto', 'local_crypto', $5, $6, $6, $7) returning id`,
        [
          opts.merchantId,
          `pay_crypto_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
          opts.amountMinor,
          opts.status,
          opts.email ?? null,
          now,
          opts.status === "succeeded" ? now : null,
        ],
      );
      const checkout = await pool.query<{ id: string }>(
        `insert into checkout_sessions(payment_link_id, merchant_id, payment_id, public_token, idempotency_key, request_fingerprint, status, customer_email, amount_minor, currency, expires_at, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, 'USD', $9, $10, $10) returning id`,
        [
          link.rows[0]!.id,
          opts.merchantId,
          payment.rows[0]!.id,
          randomUUID().replaceAll("-", "").slice(0, 32),
          `idem_${randomUUID().replaceAll("-", "")}`,
          "b".repeat(64),
          opts.email ?? null,
          opts.amountMinor,
          new Date("2026-12-03T12:00:00Z"),
          now,
        ],
      );
      const providerSessionId = `cs_crypto_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      await pool.query(
        `insert into payment_provider_sessions(checkout_session_id, payment_id, merchant_id, provider, provider_idempotency_key, request_fingerprint, status, provider_session_id, checkout_url, provider_expires_at)
         values ($1, $2, $3, 'local_crypto', $4, $5, $6, $7, $8, $9)`,
        [
          checkout.rows[0]!.id,
          payment.rows[0]!.id,
          opts.merchantId,
          `pidem_${randomUUID().replaceAll("-", "")}`,
          "c".repeat(64),
          opts.providerSessionStatus ?? "created",
          providerSessionId,
          `${ORIGIN}/crypto/checkout/${providerSessionId}`,
          new Date("2026-12-03T12:00:00Z"),
        ],
      );
      const intent = await pool.query<{ id: string }>(
        `insert into crypto_payment_intents(provider_session_id, checkout_session_id, payment_id, merchant_id, chain_deployment_id, chain_id, chain_instance_id, token_address, receiving_address, amount_usd_minor, amount_token_atomic, required_confirmations, expires_at)
         values ($1, $2, $3, $4, $5, 31337, $6, $7, $8, $9, $10, 3, $11) returning id`,
        [
          providerSessionId,
          checkout.rows[0]!.id,
          payment.rows[0]!.id,
          opts.merchantId,
          deploymentId,
          chainInstanceId,
          tokenAddress,
          `0x${opts.receivingSuffix.padStart(40, "0")}`,
          opts.amountMinor,
          (BigInt(opts.amountMinor) * 10_000n).toString(),
          new Date("2026-12-03T12:00:00Z"),
        ],
      );
      return {
        paymentId: payment.rows[0]!.id,
        checkoutId: checkout.rows[0]!.id,
        intentId: intent.rows[0]!.id,
      };
    }

    // 1. Confirmed local_crypto payment ($100.00) with TWO evidence rows (must NOT double-count!)
    const confirmed = await createBlockchainPayment({
      merchantId: merchantA,
      createdBy: ownerA,
      amountMinor: "10000",
      status: "succeeded",
      receivingSuffix: "1111",
      email: "payer@example.com",
    });
    const txHash1 = `0x${"1".repeat(64)}`;
    const txHash2 = `0x${"2".repeat(64)}`;
    await pool.query(
      `insert into crypto_transfer_evidence(intent_id, checkout_session_id, payment_id, merchant_id, chain_instance_id, tx_hash, log_index, block_number, block_hash, from_address, to_address, token_address, amount_token_atomic, confirmation_state, confirmations_observed, matched_expected_amount, confirmed_at)
       values
         ($1, $2, $3, $4, $5, $6, 0, 10, $7, $8, $9, $10, '50000000', 'mismatched', 5, false, null),
         ($1, $2, $3, $4, $5, $11, 1, 12, $12, $8, $9, $10, '100000000', 'confirmed', 4, true, now())`,
      [
        confirmed.intentId,
        confirmed.checkoutId,
        confirmed.paymentId,
        merchantA,
        chainInstanceId,
        txHash1,
        `0x${"d".repeat(64)}`,
        ANVIL_DEV_ADDRESS,
        `0x${"1111".padStart(40, "0")}`,
        tokenAddress,
        txHash2,
        `0x${"e".repeat(64)}`,
      ],
    );

    // 2. Pending local_crypto payment ($42.00) with NO transfer evidence + reconciliation_required session
    const quarantined = await createBlockchainPayment({
      merchantId: merchantA,
      createdBy: ownerA,
      amountMinor: "4200",
      status: "pending",
      providerSessionStatus: "reconciliation_required",
      receivingSuffix: "2222",
    });

    // 3. Seeded sandbox crypto-method payment ($25.00, processing, NO intent/evidence)
    await pool.query(
      `insert into payments(merchant_id, reference, amount_minor, fee_minor, fee_status, currency, status, payment_method, provider)
       values ($1, $2, 2500, 0, 'not_applicable', 'USD', 'processing', 'crypto', 'sandbox')`,
      [merchantA, `pay_seed_crypto_${randomUUID().replaceAll("-", "").slice(0, 12)}`],
    );

    // 4. Another merchant's crypto payment ($999.00) — must NEVER leak into merchantA
    await createBlockchainPayment({
      merchantId: merchantB,
      createdBy: ownerB,
      amountMinor: "99900",
      status: "succeeded",
      receivingSuffix: "3333",
    });

    const agentA = new CookieAgent();
    expect(await agentA.login("crypto-a@example.com", "InitialPassword123!")).toBe(200);

    // Cross-merchant denied (404), suspended denied (403)
    expect((await agentA.request(`/api/v1/merchants/${merchantB}/crypto/overview`)).status).toBe(
      404,
    );
    expect(
      (await agentA.request(`/api/v1/merchants/${suspendedMerchant}/crypto/overview`)).status,
    ).toBe(403);

    // Full overview for merchantA
    const res = await agentA.request(`/api/v1/merchants/${merchantA}/crypto/overview`);
    expect(res.status).toBe(200);
    const body = res.json as {
      summary: {
        confirmedVolumeMinor: string;
        confirmedTokenAtomic: string;
        confirmedCount: number;
        pendingCount: number;
        processingCount: number;
        pendingVolumeMinor: string;
        investigationCount: number;
        blockchainBackedCount: number;
        seededSandboxCount: number;
        totalCount: number;
      };
      items: Array<{
        id: string;
        isBlockchainBacked: boolean;
        investigationRequired: boolean;
        providerSessionStatus: string | null;
        crypto: {
          txHash: string | null;
          confirmationsObserved: number;
          confirmationState: string | null;
          evidenceCount: number;
        } | null;
      }>;
    };

    // Exact aggregation without duplicate fan-out from 2 evidence rows!
    expect(body.summary.confirmedVolumeMinor).toBe("10000");
    expect(body.summary.confirmedTokenAtomic).toBe("100000000");
    expect(body.summary.confirmedCount).toBe(1);
    expect(body.summary.pendingCount).toBe(1);
    expect(body.summary.processingCount).toBe(1);
    expect(body.summary.pendingVolumeMinor).toBe("6700"); // 4200 + 2500
    expect(body.summary.investigationCount).toBe(1);
    expect(body.summary.blockchainBackedCount).toBe(2);
    expect(body.summary.seededSandboxCount).toBe(1);
    expect(body.summary.totalCount).toBe(3);

    const confirmedItem = body.items.find((i) => i.id === confirmed.paymentId)!;
    expect(confirmedItem.isBlockchainBacked).toBe(true);
    expect(confirmedItem.crypto?.txHash).toBe(txHash2);
    expect(confirmedItem.crypto?.confirmationState).toBe("confirmed");
    expect(confirmedItem.crypto?.evidenceCount).toBe(2);

    const missingEvidenceItem = body.items.find((i) => i.id === quarantined.paymentId)!;
    expect(missingEvidenceItem.isBlockchainBacked).toBe(true);
    expect(missingEvidenceItem.investigationRequired).toBe(true);
    expect(missingEvidenceItem.providerSessionStatus).toBe("reconciliation_required");
    expect(missingEvidenceItem.crypto?.txHash).toBeNull();
    expect(missingEvidenceItem.crypto?.confirmationsObserved).toBe(0);
    expect(missingEvidenceItem.crypto?.confirmationState).toBeNull();
    expect(missingEvidenceItem.crypto?.evidenceCount).toBe(0);

    const seededItem = body.items.find((i) => !i.isBlockchainBacked)!;
    expect(seededItem.crypto).toBeNull();
    expect(seededItem.investigationRequired).toBe(false);

    // Search by txHash & filter investigationOnly
    const byHash = await agentA.request(
      `/api/v1/merchants/${merchantA}/crypto/overview?search=${txHash2.slice(0, 12)}`,
    );
    expect(byHash.status).toBe(200);
    expect((byHash.json as { items: unknown[] }).items).toHaveLength(1);

    const invOnly = await agentA.request(
      `/api/v1/merchants/${merchantA}/crypto/overview?investigationOnly=true`,
    );
    expect(invOnly.status).toBe(200);
    expect((invOnly.json as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([
      quarantined.paymentId,
    ]);
  });

  it("isolates customers with identical emails across merchants, excludes non-succeeded payments from confirmed volume, and tracks anonymous payments", async () => {
    const ownerA = await createUser("cust-a@example.com", "Clara", "Alpha");
    const ownerB = await createUser("cust-b@example.com", "Derek", "Beta");
    const merchantA = await createMerchant("Customers Alpha");
    const merchantB = await createMerchant("Customers Beta");
    await addMember(merchantA, ownerA, "owner");
    await addMember(merchantB, ownerB, "owner");

    const sharedEmail = "shared.buyer@example.com";
    const onlyBEmail = "exclusive.beta@example.com";

    // Merchant A: 2 succeeded ($150 + $50 = $200), 1 failed ($999 excluded), 1 anonymous
    await pool.query(
      `insert into payments(merchant_id, reference, amount_minor, fee_minor, currency, status, payment_method, provider, customer_name, customer_email, created_at, updated_at, succeeded_at)
       values
         ($1, $2, 15000, 300, 'USD', 'succeeded', 'card', 'local_simulator', 'Shared Old Name', $6, '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z'),
         ($1, $3, 5000, 100, 'USD', 'succeeded', 'card', 'local_simulator', 'Shared Latest Name', $6, '2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z'),
         ($1, $4, 99900, 0, 'USD', 'failed', 'card', 'local_simulator', null, $6, '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', null),
         ($1, $5, 1200, 0, 'USD', 'succeeded', 'card', 'local_simulator', null, null, '2026-12-03T11:00:00Z', '2026-12-03T11:00:00Z', '2026-12-03T11:00:00Z')`,
      [
        merchantA,
        `pay_ca1_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
        `pay_ca2_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
        `pay_ca3_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
        `pay_ca4_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
        sharedEmail,
      ],
    );

    // Merchant B: same sharedEmail ($777 succeeded) + exclusive email ($888 succeeded)
    await pool.query(
      `insert into payments(merchant_id, reference, amount_minor, fee_minor, currency, status, payment_method, provider, customer_name, customer_email, created_at, updated_at, succeeded_at)
       values
         ($1, $2, 77700, 0, 'USD', 'succeeded', 'card', 'local_simulator', 'Beta Persona', $4, '2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z'),
         ($1, $3, 88800, 0, 'USD', 'succeeded', 'card', 'local_simulator', 'Exclusive', $5, '2026-12-04T12:00:00Z', '2026-12-04T12:00:00Z', '2026-12-04T12:00:00Z')`,
      [
        merchantB,
        `pay_cb1_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
        `pay_cb2_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
        sharedEmail,
        onlyBEmail,
      ],
    );

    const agentA = new CookieAgent();
    expect(await agentA.login("cust-a@example.com", "InitialPassword123!")).toBe(200);

    // Merchant A sees only Merchant A's volume/name/counts for sharedEmail + 1 anonymous payment
    const listA = await agentA.request(`/api/v1/merchants/${merchantA}/customers`);
    expect(listA.status).toBe(200);
    const listBody = listA.json as {
      anonymousPaymentCount: number;
      items: Array<{
        email: string;
        name: string | null;
        confirmedVolumeMinor: string;
        confirmedPaymentCount: number;
        totalPaymentCount: number;
      }>;
    };
    expect(listBody.anonymousPaymentCount).toBe(1);
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0]).toMatchObject({
      email: sharedEmail,
      name: "Shared Latest Name",
      confirmedVolumeMinor: "20000",
      confirmedPaymentCount: 2,
      totalPaymentCount: 3,
    });

    // Customer detail on Merchant A includes only Merchant A's 3 payments (not Merchant B's!)
    const detailA = await agentA.request(
      `/api/v1/merchants/${merchantA}/customers/detail?email=${encodeURIComponent(sharedEmail)}&page=1&pageSize=2`,
    );
    expect(detailA.status).toBe(200);
    const detailBody = detailA.json as {
      customer: { confirmedVolumeMinor: string; totalPaymentCount: number };
      payments: { items: Array<{ merchantId: string }>; total: number; totalPages: number };
    };
    expect(detailBody.customer.confirmedVolumeMinor).toBe("20000");
    expect(detailBody.payments.total).toBe(3);
    expect(detailBody.payments.totalPages).toBe(2);
    expect(detailBody.payments.items).toHaveLength(2);
    expect(detailBody.payments.items.every((p) => p.merchantId === merchantA)).toBe(true);

    // Email existing only on Merchant B returns 404 on Merchant A; cross-merchant route returns 404
    expect(
      (
        await agentA.request(
          `/api/v1/merchants/${merchantA}/customers/detail?email=${encodeURIComponent(onlyBEmail)}`,
        )
      ).status,
    ).toBe(404);
    expect((await agentA.request(`/api/v1/merchants/${merchantB}/customers`)).status).toBe(404);
  });

  it("enforces RBAC, viewer PII minimization, CSRF/origin checks, secret-free settings, profile updates, and session-revoking password changes", async () => {
    const ownerId = await createUser(
      "settings-owner@example.com",
      "Olivia",
      "Owner",
      "OwnerPassword123!",
    );
    const viewerId = await createUser(
      "settings-viewer@example.com",
      "Victor",
      "Viewer",
      "ViewerPassword123!",
    );
    const outsiderId = await createUser(
      "settings-outsider@example.com",
      "Oscar",
      "Outside",
      "OutsidePassword123!",
    );
    const merchantId = await createMerchant("Settings Studio");
    await addMember(merchantId, ownerId, "owner");
    await addMember(merchantId, viewerId, "viewer");
    const otherMerchant = await createMerchant("Other Studio");
    await addMember(otherMerchant, outsiderId, "owner");

    const ownerAgent = new CookieAgent();
    const ownerSecondSession = new CookieAgent();
    const viewerAgent = new CookieAgent();
    expect(await ownerAgent.login("settings-owner@example.com", "OwnerPassword123!")).toBe(200);
    expect(await ownerSecondSession.login("settings-owner@example.com", "OwnerPassword123!")).toBe(
      200,
    );
    expect(await viewerAgent.login("settings-viewer@example.com", "ViewerPassword123!")).toBe(200);

    // 1. Cross-merchant settings denied (404)
    expect((await ownerAgent.request(`/api/v1/merchants/${otherMerchant}/settings`)).status).toBe(
      404,
    );

    // 2. Owner sees full team roster & secret-free payment configuration
    const ownerSettings = await ownerAgent.request(`/api/v1/merchants/${merchantId}/settings`);
    expect(ownerSettings.status).toBe(200);
    const serialized = JSON.stringify(ownerSettings.json);
    expect(serialized).not.toContain(FAKE_STRIPE_SECRET);
    expect(serialized).not.toContain(FAKE_CRYPTO_RPC);
    expect(serialized).not.toContain("secretKey");
    expect(serialized).not.toContain("privateKey");
    expect(serialized).not.toContain("webhookSecret");
    expect(serialized).not.toContain("rpcUrl");
    const ownerSettingsBody = ownerSettings.json as {
      canEditMerchantProfile: boolean;
      memberVisibility: string;
      teamMembers: Array<{ email: string | null; role: string; isCurrentUser: boolean }>;
    };
    expect(ownerSettingsBody.canEditMerchantProfile).toBe(true);
    expect(ownerSettingsBody.memberVisibility).toBe("full");
    expect(ownerSettingsBody.teamMembers.find((m) => m.role === "viewer")?.email).toBe(
      "settings-viewer@example.com",
    );

    // 3. Viewer gets minimized peer PII and is blocked (403) from editing merchant name
    const viewerSettings = await viewerAgent.request(`/api/v1/merchants/${merchantId}/settings`);
    expect(viewerSettings.status).toBe(200);
    const viewerBody = viewerSettings.json as {
      canEditMerchantProfile: boolean;
      memberVisibility: string;
      teamMembers: Array<{
        displayName: string;
        email: string | null;
        role: string;
        isCurrentUser: boolean;
      }>;
    };
    expect(viewerBody.canEditMerchantProfile).toBe(false);
    expect(viewerBody.memberVisibility).toBe("minimized");
    const ownerPeerAsViewer = viewerBody.teamMembers.find((m) => m.role === "owner")!;
    expect(ownerPeerAsViewer.email).toBeNull();
    expect(ownerPeerAsViewer.displayName).toBe("Olivia O.");
    const selfAsViewer = viewerBody.teamMembers.find((m) => m.isCurrentUser)!;
    expect(selfAsViewer.email).toBe("settings-viewer@example.com");

    const viewerCsrf = await viewerAgent.csrf();
    const viewerPatch = await viewerAgent.request(`/api/v1/merchants/${merchantId}`, {
      method: "PATCH",
      origin: ORIGIN,
      headers: { "content-type": "application/json", "x-csrf-token": viewerCsrf },
      body: JSON.stringify({ name: "Unauthorized Rename" }),
    });
    expect(viewerPatch.status).toBe(403);

    // 4. CSRF & Origin rejection on merchant profile & user profile & password change
    const badOrigin = await ownerAgent.request(`/api/v1/merchants/${merchantId}`, {
      method: "PATCH",
      origin: "https://evil.example",
      headers: { "content-type": "application/json", "x-csrf-token": "x".repeat(32) },
      body: JSON.stringify({ name: "Evil Rename" }),
    });
    expect(badOrigin.status).toBe(403);

    const missingCsrf = await ownerAgent.request("/api/v1/auth/profile", {
      method: "PATCH",
      origin: ORIGIN,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ firstName: "No", lastName: "Csrf" }),
    });
    expect(missingCsrf.status).toBe(403);

    // 5. Valid merchant profile & user profile updates
    const ownerCsrf = await ownerAgent.csrf();
    const merchantPatch = await ownerAgent.request(`/api/v1/merchants/${merchantId}`, {
      method: "PATCH",
      origin: ORIGIN,
      headers: { "content-type": "application/json", "x-csrf-token": ownerCsrf },
      body: JSON.stringify({ name: "Settings Studio Renamed" }),
    });
    expect(merchantPatch.status).toBe(200);
    expect((merchantPatch.json as { merchant: { name: string } }).merchant.name).toBe(
      "Settings Studio Renamed",
    );

    const profilePatch = await ownerAgent.request("/api/v1/auth/profile", {
      method: "PATCH",
      origin: ORIGIN,
      headers: { "content-type": "application/json", "x-csrf-token": ownerCsrf },
      body: JSON.stringify({ firstName: "Olive", lastName: "Updated" }),
    });
    expect(profilePatch.status).toBe(200);
    expect(
      (profilePatch.json as { user: { firstName: string; lastName: string } }).user,
    ).toMatchObject({
      firstName: "Olive",
      lastName: "Updated",
    });

    // 6. Wrong current password returns 401
    const wrongPw = await ownerAgent.request("/api/v1/auth/change-password", {
      method: "POST",
      origin: ORIGIN,
      headers: { "content-type": "application/json", "x-csrf-token": ownerCsrf },
      body: JSON.stringify({
        currentPassword: "WrongCurrentPassword1!",
        newPassword: "BrandNewPassword123!",
      }),
    });
    expect(wrongPw.status).toBe(401);

    // 7. Successful password change revokes BOTH current session AND second concurrent session!
    expect((await ownerSecondSession.request("/api/v1/auth/me")).status).toBe(200);
    const changePw = await ownerAgent.request("/api/v1/auth/change-password", {
      method: "POST",
      origin: ORIGIN,
      headers: { "content-type": "application/json", "x-csrf-token": ownerCsrf },
      body: JSON.stringify({
        currentPassword: "OwnerPassword123!",
        newPassword: "BrandNewPassword123!",
      }),
    });
    expect(changePw.status).toBe(200);
    expect(changePw.json).toEqual({
      status: "password_changed",
      reauthenticationRequired: true,
    });

    // Both sessions must now be invalidated (401)!
    expect((await ownerAgent.request("/api/v1/auth/me")).status).toBe(401);
    expect((await ownerSecondSession.request("/api/v1/auth/me")).status).toBe(401);

    // Old password fails login; new password succeeds login
    const relogin = new CookieAgent();
    expect(await relogin.login("settings-owner@example.com", "OwnerPassword123!")).toBe(401);
    expect(await relogin.login("settings-owner@example.com", "BrandNewPassword123!")).toBe(200);

    // 8. Dedicated password-change rate limiter triggers 429 after max attempts (3)
    const viewerSession = new CookieAgent();
    expect(await viewerSession.login("settings-viewer@example.com", "ViewerPassword123!")).toBe(
      200,
    );
    const vCsrf = await viewerSession.csrf();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await viewerSession.request("/api/v1/auth/change-password", {
        method: "POST",
        origin: ORIGIN,
        headers: { "content-type": "application/json", "x-csrf-token": vCsrf },
        body: JSON.stringify({
          currentPassword: "WrongPasswordAttempt!",
          newPassword: "NewViewerPassword123!",
        }),
      });
      expect(res.status).toBe(401);
    }
    const rateLimited = await viewerSession.request("/api/v1/auth/change-password", {
      method: "POST",
      origin: ORIGIN,
      headers: { "content-type": "application/json", "x-csrf-token": vCsrf },
      body: JSON.stringify({
        currentPassword: "ViewerPassword123!",
        newPassword: "NewViewerPassword123!",
      }),
    });
    expect(rateLimited.status).toBe(429);
  });
});
