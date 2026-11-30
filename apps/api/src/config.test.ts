import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { parseEnv } from "./config.js";

const SESSION_SECRET = "test-session-secret-with-at-least-32-characters";

describe("environment configuration", () => {
  it("applies safe defaults", () => {
    const config = parseEnv({
      DATABASE_URL: "postgresql://user:password@localhost:5432/flowledger",
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET,
    });

    expect(config.API_PORT).toBe(3001);
    expect(config.NODE_ENV).toBe("development");
    expect(config.CORS_ORIGINS).toEqual([]);
    expect(config.READINESS_TIMEOUT_MS).toBeGreaterThan(0);
    expect(config.REDIS_RECONNECT_MAX_ATTEMPTS).toBeGreaterThan(0);
  });

  it("rejects missing infrastructure URLs and invalid ports", () => {
    expect(() => parseEnv({ API_PORT: "invalid", SESSION_SECRET })).toThrow(ZodError);
  });

  it.each([
    {
      DATABASE_URL: "https://user:password@localhost/database",
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET,
    },
    {
      DATABASE_URL: "postgresql://user:password@localhost/database",
      REDIS_URL: "https://localhost:6379",
      SESSION_SECRET,
    },
  ])("rejects invalid infrastructure URL protocols", (environment) => {
    expect(() => parseEnv(environment)).toThrow(ZodError);
  });

  it("parses a comma-separated CORS origin allowlist", () => {
    const config = parseEnv({
      DATABASE_URL: "postgres://user:password@localhost/flowledger",
      REDIS_URL: "rediss://localhost:6379",
      SESSION_SECRET,
      CORS_ORIGINS: "https://app.example.com, http://localhost:3000",
    });

    expect(config.CORS_ORIGINS).toEqual(["https://app.example.com", "http://localhost:3000"]);
  });

  it("validates session secrets and trust proxy", () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:password@localhost/flowledger",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET: "too-short",
      }),
    ).toThrow(ZodError);
    expect(
      parseEnv({
        DATABASE_URL: "postgresql://user:password@localhost/flowledger",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET,
        TRUST_PROXY: "2",
      }).TRUST_PROXY,
    ).toBe(2);
    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:password@localhost/flowledger",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET,
        TRUST_PROXY: "true",
      }),
    ).toThrow(ZodError);
  });
});
