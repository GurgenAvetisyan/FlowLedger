import { describe, expect, it } from "vitest";
import {
  authResponseSchema,
  healthResponseSchema,
  loginRequestSchema,
  registerRequestSchema,
  readinessResponseSchema,
  membershipRoleSchema,
} from "./index.js";

describe("shared operational schemas", () => {
  it("accepts valid health and every valid readiness state", () => {
    expect(healthResponseSchema.parse({ status: "ok", version: "0.1.0" })).toEqual({
      status: "ok",
      version: "0.1.0",
    });
    const states = [
      { status: "ready", checks: { postgres: "up", redis: "up" } },
      { status: "not_ready", checks: { postgres: "down", redis: "up" } },
      { status: "not_ready", checks: { postgres: "up", redis: "down" } },
      { status: "not_ready", checks: { postgres: "down", redis: "down" } },
    ];

    for (const state of states) {
      expect(readinessResponseSchema.parse(state)).toEqual(state);
    }
  });

  it("rejects malformed or contradictory operational payloads", () => {
    expect(healthResponseSchema.safeParse({ status: "ok", version: "" }).success).toBe(false);
    const invalidStates = [
      {
        status: "ready",
        checks: { postgres: "unknown", redis: "up" },
      },
      {
        status: "ready",
        checks: { postgres: "down", redis: "up" },
      },
      {
        status: "not_ready",
        checks: { postgres: "up", redis: "up" },
      },
    ];

    for (const state of invalidStates) {
      expect(readinessResponseSchema.safeParse(state).success).toBe(false);
    }
  });
});

describe("shared authentication schemas", () => {
  it("normalizes email and accepts passwords without composition rules", () => {
    expect(
      registerRequestSchema.parse({
        email: "  OWNER@Example.COM ",
        password: "correct horse battery staple",
        firstName: "  Ada ",
        lastName: " Lovelace ",
        merchantName: "Ledger Store",
      }).email,
    ).toBe("owner@example.com");
    expect(
      loginRequestSchema.safeParse({
        email: "owner@example.com",
        password: "............",
      }).success,
    ).toBe(true);
  });

  it("rejects short, oversized, extra, and contradictory auth data", () => {
    expect(
      registerRequestSchema.safeParse({
        email: "owner@example.com",
        password: "short",
        firstName: "Ada",
        lastName: "Lovelace",
        merchantName: "Store",
      }).success,
    ).toBe(false);
    expect(
      loginRequestSchema.safeParse({
        email: "owner@example.com",
        password: "x".repeat(129),
        unexpected: true,
      }).success,
    ).toBe(false);
    expect(
      authResponseSchema.safeParse({
        user: {
          id: "00000000-0000-4000-8000-000000000001",
          email: "owner@example.com",
          firstName: "Ada",
          lastName: "Lovelace",
          status: "deleted",
          createdAt: new Date().toISOString(),
        },
        memberships: [],
      }).success,
    ).toBe(false);
    expect(membershipRoleSchema.safeParse("member").success).toBe(false);
    for (const role of ["owner", "admin", "viewer"]) {
      expect(membershipRoleSchema.safeParse(role).success).toBe(true);
    }
    expect(
      registerRequestSchema.safeParse({
        email: "owner@example.com",
        password: "correct horse battery staple",
        firstName: "Ada",
        lastName: "Lovelace",
        merchantName: "Store",
        role: "owner",
        defaultCurrency: "EUR",
      }).success,
    ).toBe(false);
    expect(
      authResponseSchema.safeParse({
        user: {
          id: "00000000-0000-4000-8000-000000000001",
          email: "owner@example.com",
          firstName: "Ada",
          lastName: "Lovelace",
          status: "active",
          createdAt: new Date().toISOString(),
          passwordHash: "must-not-leak",
        },
        memberships: [],
      }).success,
    ).toBe(false);
  });
});
