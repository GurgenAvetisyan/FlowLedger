import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { parseEnv } from "./config.js";

const SESSION_SECRET = "test-session-secret-with-at-least-32-characters";
const PUBLIC_APP_URL = "http://localhost:4173";

describe("environment configuration", () => {
  it("applies safe defaults with the local payment simulator", () => {
    const config = parseEnv({
      DATABASE_URL: "postgresql://user:password@localhost:5432/flowledger",
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET,
      PUBLIC_APP_URL,
    });

    expect(config.API_PORT).toBe(3001);
    expect(config.NODE_ENV).toBe("development");
    expect(config.CORS_ORIGINS).toEqual([]);
    expect(config.READINESS_TIMEOUT_MS).toBeGreaterThan(0);
    expect(config.REDIS_RECONNECT_MAX_ATTEMPTS).toBeGreaterThan(0);
    expect(config.PAYMENT_PROVIDER).toBe("simulator");
    expect(config.STRIPE_ENABLED).toBe(false);
    expect(config.SIMULATOR_WEBHOOK_SECRET).toBeUndefined();
  });

  it("starts without Stripe credentials in simulator mode", () => {
    const config = parseEnv({
      DATABASE_URL: "postgresql://user:password@localhost:5432/flowledger",
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET,
      PUBLIC_APP_URL,
      PAYMENT_PROVIDER: "simulator",
    });
    expect(config.PAYMENT_PROVIDER).toBe("simulator");
    expect(config.STRIPE_SECRET_KEY).toBeUndefined();
    expect(config.STRIPE_WEBHOOK_SECRET).toBeUndefined();
  });

  it("rejects missing infrastructure URLs and invalid ports", () => {
    expect(() => parseEnv({ API_PORT: "invalid", SESSION_SECRET, PUBLIC_APP_URL })).toThrow(
      ZodError,
    );
  });

  it.each([
    {
      DATABASE_URL: "https://user:password@localhost/database",
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET,
      PUBLIC_APP_URL,
    },
    {
      DATABASE_URL: "postgresql://user:password@localhost/database",
      REDIS_URL: "https://localhost:6379",
      SESSION_SECRET,
      PUBLIC_APP_URL,
    },
  ])("rejects invalid infrastructure URL protocols", (environment) => {
    expect(() => parseEnv(environment)).toThrow(ZodError);
  });

  it("parses a comma-separated CORS origin allowlist", () => {
    const config = parseEnv({
      DATABASE_URL: "postgres://user:password@localhost/flowledger",
      REDIS_URL: "rediss://localhost:6379",
      SESSION_SECRET,
      PUBLIC_APP_URL,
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
        PUBLIC_APP_URL,
      }),
    ).toThrow(ZodError);
    expect(
      parseEnv({
        DATABASE_URL: "postgresql://user:password@localhost/flowledger",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET,
        PUBLIC_APP_URL,
        TRUST_PROXY: "2",
      }).TRUST_PROXY,
    ).toBe(2);
    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:password@localhost/flowledger",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET,
        PUBLIC_APP_URL,
        TRUST_PROXY: "true",
      }),
    ).toThrow(ZodError);
  });

  it("requires complete test-mode Stripe configuration for PAYMENT_PROVIDER=stripe", () => {
    const base = {
      DATABASE_URL: "postgresql://user:password@localhost/flowledger",
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET,
      PUBLIC_APP_URL,
      PAYMENT_PROVIDER: "stripe",
    };
    expect(() => parseEnv(base)).toThrow(ZodError);
    expect(() =>
      parseEnv({
        ...base,
        STRIPE_SECRET_KEY: "sk_live_not_allowed",
        STRIPE_WEBHOOK_SECRET: "whsec_example",
      }),
    ).toThrow(ZodError);
    const config = parseEnv({
      ...base,
      STRIPE_SECRET_KEY: "sk_test_example",
      STRIPE_WEBHOOK_SECRET: "whsec_example",
    });
    expect(config.PAYMENT_PROVIDER).toBe("stripe");
    expect(config.PUBLIC_APP_URL).toBe(PUBLIC_APP_URL);
  });

  it("treats legacy STRIPE_ENABLED=true as Stripe provider selection", () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:password@localhost/flowledger",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET,
        PUBLIC_APP_URL,
        STRIPE_ENABLED: "true",
      }),
    ).toThrow(ZodError);
  });

  it("defaults INSIGHTS_PROVIDER to rules without AI credentials and validates optional AI modes", () => {
    const base = {
      DATABASE_URL: "postgresql://user:password@localhost/flowledger",
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET,
      PUBLIC_APP_URL,
    };
    const defaultCfg = parseEnv(base);
    expect(defaultCfg.INSIGHTS_PROVIDER).toBe("rules");
    expect(defaultCfg.INSIGHTS_CACHE_TTL_SECONDS).toBe(300);
    expect(defaultCfg.OPENAI_COMPATIBLE_API_KEY).toBeUndefined();

    expect(() => parseEnv({ ...base, INSIGHTS_PROVIDER: "ollama" })).toThrow(ZodError);
    expect(
      parseEnv({
        ...base,
        INSIGHTS_PROVIDER: "ollama",
        OLLAMA_BASE_URL: "http://ollama:11434",
        OLLAMA_MODEL: "qwen2.5:1.5b",
      }).OLLAMA_MODEL,
    ).toBe("qwen2.5:1.5b");

    expect(() =>
      parseEnv({
        ...base,
        INSIGHTS_PROVIDER: "openai_compatible",
        OPENAI_COMPATIBLE_BASE_URL: "http://api.openai.com/v1",
        OPENAI_COMPATIBLE_MODEL: "gpt-4o-mini",
        OPENAI_COMPATIBLE_API_KEY: "test-key",
      }),
    ).toThrow(ZodError);
    expect(
      parseEnv({
        ...base,
        INSIGHTS_PROVIDER: "openai_compatible",
        OPENAI_COMPATIBLE_BASE_URL: "https://api.example.com/v1",
        OPENAI_COMPATIBLE_MODEL: "gpt-4o-mini",
        OPENAI_COMPATIBLE_API_KEY: "test-key",
      }).INSIGHTS_PROVIDER,
    ).toBe("openai_compatible");

    // Ollama is strictly restricted to local/internal hosts without embedded credentials
    expect(() =>
      parseEnv({
        ...base,
        INSIGHTS_PROVIDER: "ollama",
        OLLAMA_BASE_URL: "https://remote-ollama.example.com",
        OLLAMA_MODEL: "qwen2.5:1.5b",
      }),
    ).toThrow(ZodError);
    expect(() =>
      parseEnv({
        ...base,
        INSIGHTS_PROVIDER: "ollama",
        OLLAMA_BASE_URL: "http://user:pass@127.0.0.1:11434",
        OLLAMA_MODEL: "qwen2.5:1.5b",
      }),
    ).toThrow(ZodError);
    expect(
      parseEnv({
        ...base,
        INSIGHTS_PROVIDER: "ollama",
        OLLAMA_BASE_URL: "http://127.0.0.1:11434",
        OLLAMA_MODEL: "qwen2.5:1.5b",
      }).INSIGHTS_PROVIDER,
    ).toBe("ollama");
  });
});
