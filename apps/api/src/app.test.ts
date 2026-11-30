import type { Response } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "./app.js";
import { createLogger } from "./logger.js";
import { type ValidatedLocals, validate, validated } from "./middleware/errors.js";

const logger = createLogger("silent");

function readinessApp(
  postgres: () => Promise<void>,
  redis: () => Promise<void>,
  readinessTimeoutMs = 50,
) {
  return createApp({
    readiness: { postgres, redis },
    readinessTimeoutMs,
    logger,
  });
}

describe("operational endpoints", () => {
  it("reports API health and version", async () => {
    const app = createApp({
      readiness: { postgres: vi.fn(), redis: vi.fn() },
      version: "1.2.3",
      logger,
    });

    const response = await request(app).get("/api/v1/health");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok", version: "1.2.3" });
  });

  it("reports ready when both dependencies respond", async () => {
    const app = readinessApp(vi.fn(), vi.fn());

    const response = await request(app).get("/api/v1/ready");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: "ready",
      checks: { postgres: "up", redis: "up" },
    });
  });

  it.each([
    { name: "postgres", postgresDown: true, redisDown: false, postgres: "down", redis: "up" },
    { name: "redis", postgresDown: false, redisDown: true, postgres: "up", redis: "down" },
    { name: "both", postgresDown: true, redisDown: true, postgres: "down", redis: "down" },
  ] as const)(
    "returns sanitized 503 when $name is down",
    async ({ postgresDown, redisDown, postgres, redis }) => {
      const app = readinessApp(
        vi.fn(async () => {
          if (postgresDown) throw new Error("database secret");
        }),
        vi.fn(async () => {
          if (redisDown) throw new Error("redis secret");
        }),
      );

      const response = await request(app).get("/api/v1/ready");

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        status: "not_ready",
        checks: { postgres, redis },
      });
      expect(JSON.stringify(response.body)).not.toContain("secret");
    },
  );

  it("bounds dependency checks and reports a timeout as down", async () => {
    const app = readinessApp(
      vi.fn(() => new Promise<void>(() => undefined)),
      vi.fn(),
      5,
    );

    const response = await request(app).get("/api/v1/ready");

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "not_ready",
      checks: { postgres: "down", redis: "up" },
    });
  });

  it("returns a sanitized unknown-route response", async () => {
    const response = await request(readinessApp(vi.fn(), vi.fn())).get("/missing");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Not found" });
  });

  it("sets Helmet security headers", async () => {
    const response = await request(readinessApp(vi.fn(), vi.fn())).get("/api/v1/health");

    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toContain("default-src");
  });
});

describe("CORS", () => {
  const app = createApp({
    readiness: { postgres: vi.fn(), redis: vi.fn() },
    corsOrigins: ["https://app.example.com"],
    logger,
  });

  it("allows configured origins", async () => {
    const response = await request(app)
      .get("/api/v1/health")
      .set("Origin", "https://app.example.com");

    expect(response.status).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe("https://app.example.com");
  });

  it("allows requests without an Origin", async () => {
    const response = await request(app).get("/api/v1/health");

    expect(response.status).toBe(200);
  });

  it("rejects unconfigured origins without detail", async () => {
    const response = await request(app)
      .get("/api/v1/health")
      .set("Origin", "https://attacker.example");

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "Origin not allowed" });
    expect(JSON.stringify(response.body)).not.toContain("attacker");
  });
});

describe("validation and errors", () => {
  const inputSchema = z.object({
    body: z.object({ name: z.string().transform((value) => value.toUpperCase()) }),
    params: z.object({}),
    query: z.object({}),
  });
  type Input = z.infer<typeof inputSchema>;

  const app = createApp({
    readiness: { postgres: vi.fn(), redis: vi.fn() },
    logger,
    configureRoutes: (router) => {
      router.post(
        "/validated",
        validate(inputSchema),
        (_request, response: Response<unknown, ValidatedLocals<Input>>) => {
          response.json(validated(response).body);
        },
      );
      router.get("/failure", () => {
        throw new Error("sensitive internal detail");
      });
    },
  });

  it("provides transformed data to downstream handlers", async () => {
    const response = await request(app).post("/validated").send({ name: "ledger" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ name: "LEDGER" });
  });

  it("returns a sanitized 400 for invalid Zod input", async () => {
    const response = await request(app).post("/validated").send({ name: 7 });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Invalid request" });
  });

  it("returns a sanitized 500 for unexpected failures", async () => {
    const response = await request(app).get("/failure");

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect(JSON.stringify(response.body)).not.toContain("sensitive");
  });
});
