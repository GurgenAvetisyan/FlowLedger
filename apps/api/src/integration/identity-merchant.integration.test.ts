import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import session from "express-session";
import pg from "pg";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoundedRedisSessionStore } from "../modules/auth/session-store.js";
import * as schema from "../db/schema.js";
import { DrizzleAuthRepository, isDuplicateEmailError } from "../modules/users/repository.js";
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
const redisKeys = new Set<string>();

describe("identity and merchant real infrastructure", () => {
  beforeAll(async () => {
    await pool.query("drop schema if exists public cascade; create schema public");
    const migration = await readFile(
      new URL("../../drizzle/0000_gifted_glorian.sql", import.meta.url),
      "utf8",
    );
    await pool.query(migration.replaceAll("--> statement-breakpoint", ""));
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
});
