import session from "express-session";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { createLogger } from "../../logger.js";
import type { MembershipRecord } from "../auth/types.js";
import type { MerchantRepository } from "./repository.js";
import { configureMerchantRoutes } from "./routes.js";

const userId = "00000000-0000-4000-8000-000000000001";
const merchantId = "00000000-0000-4000-8000-000000000002";
const membership: MembershipRecord = {
  merchant: {
    id: merchantId,
    name: "Store",
    slug: "store-abc123",
    defaultCurrency: "USD",
    status: "active",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  },
  role: "owner",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};

function build(repository: MerchantRepository, authenticated = true) {
  return createApp({
    readiness: { postgres: vi.fn(), redis: vi.fn() },
    logger: createLogger("silent"),
    configureRoutes: (router) => {
      router.use(
        session({
          secret: "test-session-secret-with-at-least-32-characters",
          resave: false,
          saveUninitialized: false,
        }),
      );
      if (authenticated) {
        router.use((requestValue, _response, next) => {
          requestValue.session.userId = userId;
          next();
        });
      }
      configureMerchantRoutes(router, repository);
    },
  });
}

describe("merchant authorization", () => {
  it.each(["owner", "admin", "viewer"] as const)("allows %s memberships to read", async (role) => {
    const permitted = { ...membership, role };
    const repository: MerchantRepository = {
      listForUser: vi.fn().mockResolvedValue([permitted]),
      findForUser: vi.fn().mockResolvedValue(permitted),
    };
    expect((await request(build(repository)).get("/api/v1/merchants")).status).toBe(200);
    expect((await request(build(repository)).get(`/api/v1/merchants/${merchantId}`)).status).toBe(
      200,
    );
  });

  it("uses the current user for membership-scoped reads", async () => {
    const repository: MerchantRepository = {
      listForUser: vi.fn().mockResolvedValue([membership]),
      findForUser: vi.fn().mockResolvedValue(membership),
    };
    expect((await request(build(repository)).get("/api/v1/merchants")).status).toBe(200);
    expect((await request(build(repository)).get(`/api/v1/merchants/${merchantId}`)).status).toBe(
      200,
    );
    expect(repository.findForUser).toHaveBeenCalledWith(userId, merchantId);
  });

  it("does not distinguish unknown merchants from cross-tenant records", async () => {
    const repository: MerchantRepository = {
      listForUser: vi.fn().mockResolvedValue([]),
      findForUser: vi.fn().mockResolvedValue(undefined),
    };
    const response = await request(build(repository)).get(`/api/v1/merchants/${merchantId}`);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Merchant not found" });
  });

  it("denies access immediately after membership revocation", async () => {
    const repository: MerchantRepository = {
      listForUser: vi.fn().mockResolvedValue([]),
      findForUser: vi.fn().mockResolvedValueOnce(membership).mockResolvedValueOnce(undefined),
    };
    const application = build(repository);
    expect((await request(application).get(`/api/v1/merchants/${merchantId}`)).status).toBe(200);
    expect((await request(application).get(`/api/v1/merchants/${merchantId}`)).status).toBe(404);
  });

  it("rejects suspended merchants and unauthenticated callers", async () => {
    const repository: MerchantRepository = {
      listForUser: vi.fn().mockResolvedValue([]),
      findForUser: vi.fn().mockResolvedValue({
        ...membership,
        merchant: { ...membership.merchant, status: "suspended" },
      }),
    };
    expect((await request(build(repository)).get(`/api/v1/merchants/${merchantId}`)).status).toBe(
      403,
    );
    expect(
      (await request(build(repository, false)).get(`/api/v1/merchants/${merchantId}`)).status,
    ).toBe(401);
  });
});
