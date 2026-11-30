import { csrfSync } from "csrf-sync";
import { csrfResponseSchema } from "@flowledger/shared";
import session, { type SessionData } from "express-session";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { createLogger } from "../../logger.js";
import { clearSessionCookie, sessionCookieOptions } from "./cookies.js";
import { hashPassword } from "./password.js";
import { configureAuthRoutes } from "./routes.js";
import type { AuthRepository, RegisteredAccount, UserRecord } from "./types.js";

const origin = "https://app.example.com";
const user: UserRecord = {
  id: "00000000-0000-4000-8000-000000000001",
  email: "owner@example.com",
  firstName: "Ada",
  lastName: "Lovelace",
  passwordHash: "",
  status: "active",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};
const account: RegisteredAccount = {
  user,
  membership: {
    merchant: {
      id: "00000000-0000-4000-8000-000000000002",
      name: "Store",
      slug: "store-abc123",
      defaultCurrency: "USD",
      status: "active",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    },
    role: "owner",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  },
};

function repository(overrides: Partial<AuthRepository> = {}): AuthRepository {
  return {
    findUserByEmail: vi.fn().mockResolvedValue(undefined),
    findUserById: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockResolvedValue(account),
    membershipsForUser: vi.fn().mockResolvedValue([account.membership]),
    ...overrides,
  };
}

function app(repositoryValue: AuthRepository, store: session.Store = new session.MemoryStore()) {
  return createApp({
    readiness: { postgres: vi.fn(), redis: vi.fn() },
    logger: createLogger("silent"),
    corsOrigins: [origin],
    configureRoutes: (router) => {
      router.use(
        session({
          secret: "test-session-secret-with-at-least-32-characters",
          store,
          resave: false,
          saveUninitialized: false,
        }),
      );
      configureAuthRoutes(router, {
        repository: repositoryValue,
        rateLimiter: { consume: vi.fn() },
        csrf: csrfSync(),
        allowedOrigins: new Set([origin]),
        secureCookies: false,
      });
    },
  });
}

async function csrf(agent: ReturnType<typeof request.agent>) {
  const response = await agent.get("/api/v1/auth/csrf").set("Origin", origin);
  return csrfResponseSchema.parse(response.body).csrfToken;
}

function firstSetCookie(value: unknown): string {
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  if (typeof value === "string") return value;
  throw new Error("Expected Set-Cookie header");
}

describe("authentication routes", () => {
  it("requires trusted JSON requests and valid CSRF", async () => {
    const application = app(repository());
    const response = await request(application).post("/api/v1/auth/login").send({
      email: "owner@example.com",
      password: "correct horse battery staple",
    });
    expect(response.status).toBe(403);

    const agent = request.agent(application);
    await csrf(agent);
    const invalidCsrf = await agent.post("/api/v1/auth/login").set("Origin", origin).send({
      email: "owner@example.com",
      password: "correct horse battery staple",
    });
    expect(invalidCsrf.status).toBe(403);
    expect(invalidCsrf.body).toEqual({ error: "Invalid CSRF token" });
  });

  it("registers atomically-backed data and establishes a session", async () => {
    const repo = repository({ findUserById: vi.fn().mockResolvedValue(user) });
    const agent = request.agent(app(repo));
    const token = await csrf(agent);
    const response = await agent
      .post("/api/v1/auth/register")
      .set("Origin", origin)
      .set("x-csrf-token", token)
      .send({
        email: " OWNER@example.com ",
        password: "correct horse battery staple",
        firstName: " Ada ",
        lastName: " Lovelace ",
        merchantName: "Store",
      });
    expect(response.status).toBe(201);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(JSON.stringify(response.body)).not.toContain("password");
    expect(response.body.user).toMatchObject({
      firstName: "Ada",
      lastName: "Lovelace",
    });
    expect(response.body.memberships[0].merchant.defaultCurrency).toBe("USD");
    expect(repo.register).toHaveBeenCalledWith(
      "owner@example.com",
      expect.stringContaining("$argon2id$"),
      "Ada",
      "Lovelace",
      "Store",
    );
    expect((await agent.get("/api/v1/auth/me")).status).toBe(200);
  });

  it("returns generic duplicate and credential failures", async () => {
    const duplicate = {
      cause: { code: "23505", constraint: "users_email_unique" },
    };
    const registerAgent = request.agent(
      app(repository({ register: vi.fn().mockRejectedValue(duplicate) })),
    );
    const registerToken = await csrf(registerAgent);
    const registerResponse = await registerAgent
      .post("/api/v1/auth/register")
      .set("Origin", origin)
      .set("x-csrf-token", registerToken)
      .send({
        email: "owner@example.com",
        password: "correct horse battery staple",
        firstName: "Ada",
        lastName: "Lovelace",
        merchantName: "Store",
      });
    expect(registerResponse.status).toBe(409);
    expect(registerResponse.body).toEqual({ error: "Unable to register" });

    const loginAgent = request.agent(app(repository()));
    const loginToken = await csrf(loginAgent);
    const loginResponse = await loginAgent
      .post("/api/v1/auth/login")
      .set("Origin", origin)
      .set("x-csrf-token", loginToken)
      .send({ email: "missing@example.com", password: "correct horse battery staple" });
    expect(loginResponse.status).toBe(401);
    expect(loginResponse.body).toEqual({ error: "Invalid email or password" });
  });

  it("returns 503 after commit on session failure and allows later login recovery", async () => {
    class ToggleStore extends session.MemoryStore {
      fail = false;
      override set(id: string, value: SessionData, callback?: (error?: unknown) => void): void {
        if (this.fail) return callback?.(new Error("Redis unavailable"));
        super.set(id, value, callback);
      }
    }
    const store = new ToggleStore();
    let persistedHash = "";
    const register = vi.fn<AuthRepository["register"]>(async (_email, passwordHash) => {
      persistedHash = passwordHash;
      return { ...account, user: { ...user, passwordHash } };
    });
    const findUserByEmail = vi.fn<AuthRepository["findUserByEmail"]>(async () =>
      persistedHash ? { ...user, passwordHash: persistedHash } : undefined,
    );
    const repo = repository({ register, findUserByEmail });
    const agent = request.agent(app(repo, store));
    const token = await csrf(agent);
    store.fail = true;
    const response = await agent
      .post("/api/v1/auth/register")
      .set("Origin", origin)
      .set("x-csrf-token", token)
      .send({
        email: "owner@example.com",
        password: "correct horse battery staple",
        firstName: "Ada",
        lastName: "Lovelace",
        merchantName: "Store",
      });
    expect(repo.register).toHaveBeenCalledOnce();
    expect(response.status).toBe(503);

    store.fail = false;
    const recoveryToken = await csrf(agent);
    const recovery = await agent
      .post("/api/v1/auth/login")
      .set("Origin", origin)
      .set("x-csrf-token", recoveryToken)
      .send({ email: user.email, password: "correct horse battery staple" });
    expect(recovery.status).toBe(200);
  });

  it("rotates the session on login, destroys it, and clears the cookie on logout", async () => {
    const passwordHash = await hashPassword("correct horse battery staple");
    const active = { ...user, passwordHash };
    const agent = request.agent(
      app(repository({ findUserByEmail: vi.fn().mockResolvedValue(active) })),
    );
    const anonymousCsrf = await agent.get("/api/v1/auth/csrf").set("Origin", origin);
    const anonymousCookie = firstSetCookie(anonymousCsrf.headers["set-cookie"]);
    const loginToken = csrfResponseSchema.parse(anonymousCsrf.body).csrfToken;
    const login = await agent
      .post("/api/v1/auth/login")
      .set("Origin", origin)
      .set("x-csrf-token", loginToken)
      .send({ email: active.email, password: "correct horse battery staple" });
    expect(login.status).toBe(200);
    const authenticatedCookie = firstSetCookie(login.headers["set-cookie"]);
    expect(authenticatedCookie.split(";")[0]).not.toBe(anonymousCookie.split(";")[0]);
    const logoutToken = await csrf(agent);
    const logout = await agent
      .post("/api/v1/auth/logout")
      .set("Origin", origin)
      .set("x-csrf-token", logoutToken)
      .send({});
    expect(logout.status).toBe(204);
    const clearedCookie = firstSetCookie(logout.headers["set-cookie"]);
    expect(clearedCookie).toContain("flowledger.sid=;");
    expect(clearedCookie).toContain("Path=/");
    expect(clearedCookie).toContain("HttpOnly");
    expect(clearedCookie).toContain("SameSite=Lax");
    expect((await agent.get("/api/v1/auth/me")).status).toBe(401);
  });

  it.each(["suspended", "disabled"] as const)(
    "returns generic invalid credentials for %s accounts",
    async (status) => {
      const passwordHash = await hashPassword("correct horse battery staple");
      const agent = request.agent(
        app(
          repository({
            findUserByEmail: vi.fn().mockResolvedValue({ ...user, passwordHash, status }),
          }),
        ),
      );
      const token = await csrf(agent);
      const response = await agent
        .post("/api/v1/auth/login")
        .set("Origin", origin)
        .set("x-csrf-token", token)
        .send({ email: user.email, password: "correct horse battery staple" });
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Invalid email or password" });
    },
  );

  it("marks production cookie cleanup Secure", async () => {
    expect(sessionCookieOptions(true, 60_000)).toMatchObject({
      secure: true,
      sameSite: "lax",
      httpOnly: true,
      path: "/",
    });
    const application = createApp({
      readiness: { postgres: vi.fn(), redis: vi.fn() },
      logger: createLogger("silent"),
      configureRoutes: (router) => {
        router.get("/clear", (_request, response) => {
          clearSessionCookie(response, true);
          response.status(204).end();
        });
      },
    });
    const response = await request(application).get("/clear");
    expect(firstSetCookie(response.headers["set-cookie"])).toContain("Secure");
  });
});
