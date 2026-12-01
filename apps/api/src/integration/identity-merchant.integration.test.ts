import { readdir, readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import session from "express-session";
import pg from "pg";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoundedRedisSessionStore } from "../modules/auth/session-store.js";
import * as schema from "../db/schema.js";
import { DrizzleAuthRepository, isDuplicateEmailError } from "../modules/users/repository.js";
import { DrizzlePaymentRepository } from "../modules/payments/repository.js";
import { InvalidPaymentTransitionError } from "../modules/payments/transitions.js";
import { CheckoutRateLimiter } from "../modules/payment-links/rate-limit.js";
import { DrizzlePaymentLinkRepository } from "../modules/payment-links/repository.js";
import { assertIsolatedIntegrationTargets } from "../testing/integration-safety.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
if (!databaseUrl || !redisUrl) {
  throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required for integration tests");
}

assertIsolatedIntegrationTargets(databaseUrl, redisUrl);

const pool = new pg.Pool({ connectionString: databaseUrl });
const redis = createClient({ url: redisUrl });
const database = drizzle(pool, { schema });
const authRepository = new DrizzleAuthRepository(database);
const paymentRepository = new DrizzlePaymentRepository(database);
const paymentLinkRepository = new DrizzlePaymentLinkRepository(database);
const redisKeys = new Set<string>();
const migrationUserEmail = "migration-preservation@example.com";
const migrationMerchantSlug = "migration-preservation";
const migrationPaymentReference = "pay_migration_preservation";

async function createPaymentTenant(
  merchantStatus: "active" | "suspended" = "active",
  role: "owner" | "admin" | "viewer" = "owner",
) {
  const user = await pool.query<{ id: string }>(
    "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
    [`payments-${randomUUID()}@example.com`, "Payment", "Tester", "hash"],
  );
  const merchant = await pool.query<{ id: string }>(
    "insert into merchants(name, slug, default_currency, status) values ($1, $2, $3, $4) returning id",
    ["Payment Store", `payment-store-${randomUUID()}`, "USD", merchantStatus],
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

async function insertPayment(
  merchantId: string,
  values: {
    amountMinor?: string;
    feeMinor?: string;
    currency?: string;
    status?: "pending" | "processing" | "succeeded" | "failed" | "expired";
    method?: "card" | "bank_transfer" | "crypto";
    customerName?: string;
    createdAt?: Date;
    succeededAt?: Date;
  } = {},
) {
  const status = values.status ?? "pending";
  const createdAt = values.createdAt ?? new Date("2026-01-02T12:00:00Z");
  const payment = await pool.query<{ id: string }>(
    `insert into payments(
       merchant_id, reference, amount_minor, fee_minor, currency, status,
       payment_method, provider, customer_name, customer_email, created_at, updated_at, succeeded_at
     ) values ($1, $2, $3, $4, $5, $6, $7, 'sandbox', $8, $9, $10, $10, $11)
     returning id`,
    [
      merchantId,
      `pay_test_${randomUUID().replaceAll("-", "")}`,
      values.amountMinor ?? "10000",
      values.feeMinor ?? "300",
      values.currency ?? "USD",
      status,
      values.method ?? "card",
      values.customerName ?? "Fictional Customer",
      `customer-${randomUUID()}@example.com`,
      createdAt,
      status === "succeeded" ? (values.succeededAt ?? createdAt) : null,
    ],
  );
  const paymentId = payment.rows[0]!.id;
  await pool.query(
    `insert into payment_events(payment_id, previous_status, new_status, event_type, created_at)
     values ($1, null, $2, 'created', $3)`,
    [paymentId, status, createdAt],
  );
  return paymentId;
}

describe("identity and merchant real infrastructure", () => {
  beforeAll(async () => {
    await pool.query("drop schema if exists public cascade; create schema public");
    const migrationsDirectory = new URL("../../drizzle/", import.meta.url);
    const migrations = (await readdir(migrationsDirectory))
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort();
    for (const [index, name] of migrations.entries()) {
      const migration = await readFile(new URL(name, migrationsDirectory), "utf8");
      await pool.query(migration.replaceAll("--> statement-breakpoint", ""));
      if (index === 0 && migrations.length > 1) {
        await pool.query(
          "insert into users(email, first_name, last_name, password_hash) values ($1, 'Migration', 'User', 'hash')",
          [migrationUserEmail],
        );
        await pool.query(
          "insert into merchants(name, slug, default_currency) values ('Migration Merchant', $1, 'USD')",
          [migrationMerchantSlug],
        );
      }
      if (
        name.startsWith("0001_") &&
        migrations.some((candidate) => candidate.startsWith("0002_"))
      ) {
        await pool.query(
          `insert into payments
            (merchant_id, reference, amount_minor, fee_minor, currency, status, payment_method,
             provider)
           select id, $1, 1250, 25, 'USD', 'pending', 'card', 'sandbox'
           from merchants where slug = $2`,
          [migrationPaymentReference, migrationMerchantSlug],
        );
      }
    }
    await redis.connect();
  });

  afterAll(async () => {
    if (redis.isOpen) {
      if (redisKeys.size > 0) await redis.del([...redisKeys]);
      await redis.quit();
    }
    await pool.query("drop schema if exists public cascade; create schema public");
    await pool.end();
  });

  it("migrates an empty database and enforces normalized email and membership uniqueness", async () => {
    const table = await pool.query<{ name: string | null }>(
      "select to_regclass('public.users') name",
    );
    expect(table.rows[0]?.name).toBe("users");
    const preserved = await pool.query<{ users: string; merchants: string; payments: string }>(
      `select
         (select count(*)::text from users where email = $1) users,
         (select count(*)::text from merchants where slug = $2) merchants,
         (select count(*)::text from payments where reference = $3) payments`,
      [migrationUserEmail, migrationMerchantSlug, migrationPaymentReference],
    );
    expect(preserved.rows[0]).toEqual({ users: "1", merchants: "1", payments: "1" });
    await expect(
      pool.query(
        "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4)",
        [" Owner@Example.com ", "Ada", "Lovelace", "hash"],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    const user = await pool.query<{ id: string }>(
      "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
      ["owner@example.com", "Ada", "Lovelace", "hash"],
    );
    const merchant = await pool.query<{ id: string }>(
      "insert into merchants(name, slug, default_currency) values ($1, $2, $3) returning id",
      ["Store", `store-${randomUUID()}`, "USD"],
    );
    const values = [merchant.rows[0]?.id, user.rows[0]?.id, "owner"];
    await pool.query(
      "insert into merchant_members(merchant_id, user_id, role) values ($1, $2, $3)",
      values,
    );
    await expect(
      pool.query(
        "insert into merchant_members(merchant_id, user_id, role) values ($1, $2, $3)",
        values,
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("rolls back registration work as one transaction", async () => {
    const client = await pool.connect();
    const email = `rollback-${randomUUID()}@example.com`;
    try {
      await client.query("begin");
      await client.query(
        "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4)",
        [email, "Ada", "Lovelace", "hash"],
      );
      await client.query("rollback");
    } finally {
      client.release();
    }
    const result = await pool.query<{ count: string }>(
      "select count(*) count from users where email = $1",
      [email],
    );
    expect(result.rows[0]?.count).toBe("0");
  });

  it("creates one owner account under concurrent duplicate registration", async () => {
    const email = `concurrent-${randomUUID()}@example.com`;
    const results = await Promise.allSettled([
      authRepository.register(email, "hash", "Ada", "Lovelace", "Concurrent Store"),
      authRepository.register(email, "hash", "Ada", "Lovelace", "Concurrent Store"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(rejected).toBeDefined();
    expect(isDuplicateEmailError(rejected?.reason)).toBe(true);

    const stored = await pool.query<{
      first_name: string;
      last_name: string;
      role: string;
      default_currency: string;
    }>(
      `select u.first_name, u.last_name, mm.role, m.default_currency
       from users u
       join merchant_members mm on mm.user_id = u.id
       join merchants m on m.id = mm.merchant_id
       where u.email = $1`,
      [email],
    );
    expect(stored.rows).toEqual([
      {
        first_name: "Ada",
        last_name: "Lovelace",
        role: "owner",
        default_currency: "USD",
      },
    ]);
  });

  it("rolls back the user when merchant creation fails", async () => {
    const email = `merchant-failure-${randomUUID()}@example.com`;
    await expect(
      authRepository.register(email, "hash", "Ada", "Lovelace", "x".repeat(121)),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
    const result = await pool.query<{ count: string }>(
      "select count(*) count from users where email = $1",
      [email],
    );
    expect(result.rows[0]?.count).toBe("0");
  });

  it("scopes merchant reads by membership", async () => {
    const outsider = await pool.query<{ id: string }>(
      "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
      [`outsider-${randomUUID()}@example.com`, "Grace", "Hopper", "hash"],
    );
    const merchant = await pool.query<{ id: string }>("select id from merchants limit 1");
    const result = await pool.query(
      `select m.id from merchants m
       inner join merchant_members mm on mm.merchant_id = m.id
       where mm.user_id = $1 and m.id = $2`,
      [outsider.rows[0]?.id, merchant.rows[0]?.id],
    );
    expect(result.rowCount).toBe(0);
  });

  it("allows all read roles and denies reads after membership revocation", async () => {
    const merchant = await pool.query<{ id: string }>("select id from merchants limit 1");
    const merchantId = merchant.rows[0]?.id;
    for (const role of ["owner", "admin", "viewer"]) {
      const email = `${role}-${randomUUID()}@example.com`;
      const user = await pool.query<{ id: string }>(
        "insert into users(email, first_name, last_name, password_hash) values ($1, $2, $3, $4) returning id",
        [email, "Read", "User", "hash"],
      );
      const userId = user.rows[0]?.id;
      await pool.query(
        "insert into merchant_members(merchant_id, user_id, role) values ($1, $2, $3)",
        [merchantId, userId, role],
      );
      expect(await authRepository.membershipsForUser(userId ?? "")).toHaveLength(1);
      await pool.query("delete from merchant_members where merchant_id = $1 and user_id = $2", [
        merchantId,
        userId,
      ]);
      expect(await authRepository.membershipsForUser(userId ?? "")).toHaveLength(0);
    }
  });

  it("aligns session TTL and revokes sessions", async () => {
    const prefix = `flowledger:integration:${randomUUID()}:`;
    redisKeys.add(`${prefix}sid`);
    const store = new BoundedRedisSessionStore(redis, prefix, 60_000, 1_000);
    const value = { cookie: new session.Cookie({ maxAge: 20_000 }), userId: randomUUID() };
    await new Promise<void>((resolve, reject) =>
      store.set("sid", value, (error) => (error ? reject(error) : resolve())),
    );
    const ttl = await redis.pTTL(`${prefix}sid`);
    expect(ttl).toBeGreaterThan(15_000);
    expect(ttl).toBeLessThanOrEqual(20_000);
    await new Promise<void>((resolve, reject) =>
      store.destroy("sid", (error) => (error ? reject(error) : resolve())),
    );
    expect(await redis.exists(`${prefix}sid`)).toBe(0);
  });

  it("applies payment migrations and enforces exact-money database constraints", async () => {
    const { merchantId } = await createPaymentTenant();
    const table = await pool.query<{ name: string | null }>(
      "select to_regclass('public.payments') name",
    );
    expect(table.rows[0]?.name).toBe("payments");
    await expect(
      pool.query(
        `insert into payments(merchant_id, reference, amount_minor, fee_minor, currency, payment_method, provider)
         values ($1, $2, 0, 0, 'USD', 'card', 'sandbox')`,
        [merchantId, `pay_test_${randomUUID().replaceAll("-", "")}`],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(
        `insert into payments(merchant_id, reference, amount_minor, fee_minor, currency, payment_method, provider)
         values ($1, $2, 100, 101, 'USD', 'card', 'sandbox')`,
        [merchantId, `pay_test_${randomUUID().replaceAll("-", "")}`],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const paymentId = await insertPayment(merchantId, {
      amountMinor: "9007199254740993",
      feeMinor: "1",
    });
    const stored = await pool.query<{ amount: string }>(
      "select amount_minor::text amount from payments where id = $1",
      [paymentId],
    );
    expect(stored.rows[0]?.amount).toBe("9007199254740993");
  });

  it("serializes concurrent terminal transitions and records history transactionally", async () => {
    const { merchantId } = await createPaymentTenant();
    const paymentId = await insertPayment(merchantId);
    const outcomes = await Promise.allSettled([
      paymentRepository.transition(
        merchantId,
        paymentId,
        "succeeded",
        new Date("2026-01-03T00:00:00Z"),
      ),
      paymentRepository.transition(
        merchantId,
        paymentId,
        "failed",
        new Date("2026-01-03T00:00:01Z"),
      ),
    ]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const rejection = outcomes.find(({ status }) => status === "rejected");
    expect(rejection).toMatchObject({ reason: expect.any(InvalidPaymentTransitionError) });
    const result = await pool.query<{ status: string; event_count: string }>(
      `select p.status, count(pe.id)::text event_count
       from payments p join payment_events pe on pe.payment_id = p.id
       where p.id = $1 group by p.status`,
      [paymentId],
    );
    expect(["succeeded", "failed"]).toContain(result.rows[0]?.status);
    expect(result.rows[0]?.event_count).toBe("2");
    await expect(
      paymentRepository.transition(merchantId, paymentId, "processing"),
    ).rejects.toBeInstanceOf(InvalidPaymentTransitionError);
  });

  it("calculates merchant analytics with exact cohort, currency, and UTC interval semantics", async () => {
    const { userId, merchantId } = await createPaymentTenant();
    const interval = {
      start: new Date("2026-01-01T00:00:00Z"),
      end: new Date("2026-01-04T00:00:00Z"),
    };
    await insertPayment(merchantId, {
      amountMinor: "9007199254740993",
      feeMinor: "93",
      status: "succeeded",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      succeededAt: new Date("2026-01-02T10:00:00Z"),
    });
    await insertPayment(merchantId, {
      amountMinor: "2000",
      feeMinor: "20",
      status: "failed",
      createdAt: new Date("2026-01-02T11:00:00Z"),
    });
    await insertPayment(merchantId, {
      status: "pending",
      createdAt: new Date("2026-01-03T23:59:59Z"),
    });
    await insertPayment(merchantId, {
      status: "expired",
      createdAt: new Date("2026-01-02T12:00:00Z"),
    });
    await insertPayment(merchantId, {
      currency: "EUR",
      status: "succeeded",
      createdAt: new Date("2026-01-02T12:00:00Z"),
      succeededAt: new Date("2026-01-02T12:00:00Z"),
    });
    await insertPayment(merchantId, {
      status: "succeeded",
      createdAt: interval.end,
      succeededAt: interval.end,
    });
    const result = await paymentRepository.dashboard(userId, merchantId, {
      interval,
      currency: "USD",
    });
    expect(result.access).toBe("authorized");
    if (result.access !== "authorized") throw new Error("Expected authorized analytics");
    expect(result.value).toMatchObject({
      grossRevenueMinor: "9007199254740993",
      netRevenueMinor: "9007199254740900",
      totalFeesMinor: "93",
      totalPayments: 4,
      successfulPayments: 1,
      failedPayments: 1,
      pendingPayments: 1,
      successRate: 50,
      previousPeriod: {
        grossRevenueMinor: "0",
        grossRevenueChangePercent: null,
        totalPaymentsChangePercent: null,
      },
    });
    expect(result.value.revenueByDay).toEqual([
      { date: "2026-01-01", grossRevenueMinor: "0" },
      { date: "2026-01-02", grossRevenueMinor: "9007199254740993" },
      { date: "2026-01-03", grossRevenueMinor: "0" },
    ]);
  });

  it("keeps list, detail, history, and suspended-merchant reads tenant scoped", async () => {
    const first = await createPaymentTenant();
    const second = await createPaymentTenant();
    const suspended = await createPaymentTenant("suspended");
    const firstPayment = await insertPayment(first.merchantId, {
      customerName: "Searchable Fiction",
      amountMinor: "500",
    });
    await insertPayment(first.merchantId, { amountMinor: "500" });
    const secondPayment = await insertPayment(second.merchantId, { amountMinor: "999999" });

    const list = await paymentRepository.list(first.userId, first.merchantId, {
      search: "Searchable",
      sort: "amount",
      direction: "asc",
      page: 1,
      pageSize: 1,
    });
    expect(list.access).toBe("authorized");
    if (list.access !== "authorized") throw new Error("Expected authorized list");
    expect(list.value).toMatchObject({ total: 1, totalPages: 1 });
    expect(list.value.items[0]?.id).toBe(firstPayment);

    expect(await paymentRepository.detail(first.userId, first.merchantId, secondPayment)).toEqual({
      access: "authorized",
      value: undefined,
    });
    expect(await paymentRepository.events(first.userId, first.merchantId, secondPayment)).toEqual({
      access: "authorized",
      value: undefined,
    });
    expect(
      (
        await paymentRepository.list(first.userId, second.merchantId, {
          sort: "created_at",
          direction: "desc",
          page: 1,
          pageSize: 25,
        })
      ).access,
    ).toBe("not_found");
    expect(
      (
        await paymentRepository.list(suspended.userId, suspended.merchantId, {
          sort: "created_at",
          direction: "desc",
          page: 1,
          pageSize: 25,
        })
      ).access,
    ).toBe("suspended");
  });

  it("enforces payment-link constraints, permissions, expiration, and tenant isolation", async () => {
    const owner = await createPaymentTenant();
    const admin = await createPaymentTenant("active", "admin");
    const viewer = await createPaymentTenant("active", "viewer");
    const suspended = await createPaymentTenant("suspended");
    const now = new Date("2026-03-01T12:00:00.000Z");
    const input = {
      title: "Fictional order",
      description: "Sandbox checkout",
      amountMinor: "2500",
      currency: "USD" as const,
      expiresAt: "2026-03-02T12:00:00.000Z",
    };

    const created = await paymentLinkRepository.create(owner.userId, owner.merchantId, input, now);
    const adminCreated = await paymentLinkRepository.create(
      admin.userId,
      admin.merchantId,
      input,
      now,
    );
    expect(created.access).toBe("authorized");
    expect(adminCreated.access).toBe("authorized");
    expect(
      (await paymentLinkRepository.create(viewer.userId, viewer.merchantId, input, now)).access,
    ).toBe("forbidden");
    expect(
      (await paymentLinkRepository.create(suspended.userId, suspended.merchantId, input, now))
        .access,
    ).toBe("suspended");
    if (created.access !== "authorized") throw new Error("Expected payment link");

    expect(
      (await paymentLinkRepository.detail(viewer.userId, owner.merchantId, created.value.id))
        .access,
    ).toBe("not_found");
    expect(
      await paymentLinkRepository.detail(owner.userId, owner.merchantId, adminCreated.value!.id),
    ).toEqual({ access: "authorized", value: undefined });
    expect((await paymentLinkRepository.publicLink(created.value.publicToken, now))?.status).toBe(
      "active",
    );
    expect(
      (
        await paymentLinkRepository.publicLink(
          created.value.publicToken,
          new Date("2026-03-02T12:00:00.000Z"),
        )
      )?.status,
    ).toBe("expired");

    await expect(
      pool.query(
        `insert into payment_links
          (merchant_id, reference, public_token, title, amount_minor, currency, status,
           created_by_user_id, created_at, updated_at)
         values ($1, $2, $3, $4, 99, 'USD', 'active', $5, $6, $6)`,
        [
          owner.merchantId,
          `pl_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          randomUUID().replaceAll("-", "").slice(0, 32),
          "Below minimum",
          owner.userId,
          now,
        ],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    expect(
      (
        await paymentLinkRepository.deactivate(
          owner.userId,
          owner.merchantId,
          created.value.id,
          now,
        )
      ).value?.status,
    ).toBe("deactivated");
    expect(
      (
        await paymentLinkRepository.deactivate(
          owner.userId,
          owner.merchantId,
          created.value.id,
          now,
        )
      ).value?.status,
    ).toBe("deactivated");
  });

  it("creates checkout atomically and preserves database-backed idempotency under concurrency", async () => {
    const tenant = await createPaymentTenant();
    const now = new Date("2026-04-01T00:00:00.000Z");
    const linkResult = await paymentLinkRepository.create(
      tenant.userId,
      tenant.merchantId,
      {
        title: "Concurrent sandbox order",
        amountMinor: "2500",
        currency: "USD",
      },
      now,
    );
    if (linkResult.access !== "authorized") throw new Error("Expected payment link");
    const request = {
      idempotencyKey: randomUUID(),
      requestFingerprint: createHash("sha256").update("fiction@example.com").digest("hex"),
      customerEmail: "fiction@example.com",
    };

    const concurrent = await Promise.all([
      paymentLinkRepository.initiateCheckout(linkResult.value.publicToken, request, now),
      paymentLinkRepository.initiateCheckout(linkResult.value.publicToken, request, now),
    ]);
    expect(concurrent.map((result) => result.outcome).sort()).toEqual(["created", "existing"]);
    const checkoutToken =
      concurrent.find((result) => "value" in result)?.value?.checkoutToken ?? "";
    expect(checkoutToken).not.toBe("");

    expect(
      await paymentLinkRepository.initiateCheckout(
        linkResult.value.publicToken,
        { ...request, requestFingerprint: "a".repeat(64) },
        now,
      ),
    ).toEqual({ outcome: "conflict" });
    const counts = await pool.query<{ sessions: string; payments: string; events: string }>(
      `select
        (select count(*) from checkout_sessions where payment_link_id = $1) as sessions,
        (select count(*) from payments where merchant_id = $2 and provider = 'sandbox_checkout') as payments,
        (select count(*) from payment_events pe join payments p on p.id = pe.payment_id
          where p.merchant_id = $2 and p.provider = 'sandbox_checkout') as events`,
      [linkResult.value.id, tenant.merchantId],
    );
    expect(counts.rows[0]).toEqual({ sessions: "1", payments: "1", events: "1" });
    expect(
      await paymentLinkRepository.publicStatus(linkResult.value.publicToken, now),
    ).toBeUndefined();
    expect((await paymentLinkRepository.publicStatus(checkoutToken, now))?.status).toBe("pending");

    const dashboard = await paymentRepository.dashboard(tenant.userId, tenant.merchantId, {
      interval: {
        start: new Date("2026-04-01T00:00:00.000Z"),
        end: new Date("2026-04-02T00:00:00.000Z"),
      },
      currency: "USD",
    });
    expect(dashboard.access).toBe("authorized");
    if (dashboard.access !== "authorized") throw new Error("Expected dashboard");
    expect(dashboard.value).toMatchObject({
      grossRevenueMinor: "0",
      netRevenueMinor: "0",
      totalPayments: 1,
      pendingPayments: 1,
    });
  });

  it("rolls back checkout failures and serializes deactivation with initiation", async () => {
    const tenant = await createPaymentTenant();
    const now = new Date("2026-05-01T00:00:00.000Z");
    const link = await paymentLinkRepository.create(
      tenant.userId,
      tenant.merchantId,
      { title: "Rollback sandbox order", amountMinor: "1000", currency: "USD" },
      now,
    );
    if (link.access !== "authorized") throw new Error("Expected payment link");

    await expect(
      paymentLinkRepository.initiateCheckout(
        link.value.publicToken,
        {
          idempotencyKey: "invalid",
          requestFingerprint: createHash("sha256").update("").digest("hex"),
          customerEmail: null,
        },
        now,
      ),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
    const rolledBack = await pool.query<{ total: string }>(
      "select count(*) as total from payments where merchant_id = $1 and provider = 'sandbox_checkout'",
      [tenant.merchantId],
    );
    expect(rolledBack.rows[0]?.total).toBe("0");

    const request = {
      idempotencyKey: randomUUID(),
      requestFingerprint: createHash("sha256").update("").digest("hex"),
      customerEmail: null,
    };
    const [checkout, deactivation] = await Promise.all([
      paymentLinkRepository.initiateCheckout(link.value.publicToken, request, now),
      paymentLinkRepository.deactivate(tenant.userId, tenant.merchantId, link.value.id, now),
    ]);
    expect(deactivation.value?.status).toBe("deactivated");
    expect(["created", "unavailable"]).toContain(checkout.outcome);
    const afterRace = await pool.query<{ total: string }>(
      "select count(*) as total from checkout_sessions where payment_link_id = $1",
      [link.value.id],
    );
    expect(Number(afterRace.rows[0]?.total)).toBeLessThanOrEqual(1);
    if (checkout.outcome === "created") {
      expect(
        (await paymentLinkRepository.initiateCheckout(link.value.publicToken, request, now))
          .outcome,
      ).toBe("existing");
    }
    expect(
      (
        await paymentLinkRepository.initiateCheckout(
          link.value.publicToken,
          { ...request, idempotencyKey: randomUUID() },
          now,
        )
      ).outcome,
    ).toBe("unavailable");
  });

  it("enforces checkout rate limits through the isolated Redis service", async () => {
    await redis.flushDb();
    const limiter = new CheckoutRateLimiter(
      redis,
      "integration-rate-limit-secret",
      60_000,
      1,
      1_000,
    );
    const token = randomUUID().replaceAll("-", "").slice(0, 32);
    await expect(limiter.consume("checkout", "192.0.2.10", token)).resolves.toBeUndefined();
    await expect(limiter.consume("checkout", "192.0.2.10", token)).rejects.toMatchObject({
      status: 429,
    });
  });
});
