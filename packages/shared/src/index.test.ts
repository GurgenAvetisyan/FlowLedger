import { describe, expect, it } from "vitest";
import { healthResponseSchema, readinessResponseSchema } from "./index.js";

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
