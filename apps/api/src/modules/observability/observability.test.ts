import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpMetricsMiddleware } from "./http-middleware.js";
import {
  createMetrics,
  getMetrics,
  renderMetrics,
  resetMetricsForTests,
  boundedProviderLabel,
} from "./metrics.js";
import { normalizeHttpRoute, statusClass } from "./route-normalize.js";
import { startOpenTelemetry, shutdownOpenTelemetry } from "./otel.js";
import { recordWebhook, setDependencyUp } from "./instrumentation.js";

describe("observability helpers", () => {
  afterEach(() => {
    resetMetricsForTests();
  });

  it("normalizes high-cardinality paths into bounded route templates", () => {
    expect(
      normalizeHttpRoute("GET", "/api/v1/merchants/11111111-1111-4111-8111-111111111111/payments"),
    ).toBe("GET /api/v1/merchants/:id/payments");
    expect(
      normalizeHttpRoute(
        "POST",
        "/api/v1/public/checkout/CCCCCCCCCCCCCCCCDDDDDDDDDDDDDDDD/refresh",
      ),
    ).toBe("POST /api/v1/public/checkout/:token/:action");
    expect(statusClass(503)).toBe("5xx");
    expect(boundedProviderLabel("local_simulator")).toBe("local_simulator");
    expect(boundedProviderLabel("acct_secret")).toBe("other");
  });

  it("increments HTTP metrics without leaking identifiers into label values", async () => {
    createMetrics("api", true);
    const app = express();
    app.use(createHttpMetricsMiddleware());
    app.get("/api/v1/health", (_req, res) => {
      res.status(200).json({ status: "ok" });
    });
    app.get("/api/v1/merchants/:id/payments", (_req, res) => {
      res.status(200).json({ items: [] });
    });

    await request(app).get("/api/v1/health").expect(200);
    await request(app)
      .get("/api/v1/merchants/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/payments")
      .expect(200);

    const body = await renderMetrics(getMetrics());
    expect(body).toContain("flowledger_http_requests_total");
    expect(body).toContain('route="GET /api/v1/health"');
    expect(body).toContain('route="GET /api/v1/merchants/:id/payments"');
    expect(body).not.toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(body).not.toContain("@");
  });

  it("records webhook metrics with bounded provider labels", async () => {
    createMetrics("api", true);
    setDependencyUp("postgres", true);
    setDependencyUp("redis", true);
    recordWebhook("local_simulator", "processed");
    const body = await renderMetrics(getMetrics());
    expect(body).toContain("flowledger_webhook_total");
    expect(body).toContain('provider="local_simulator"');
    expect(body).toContain('outcome="processed"');
    expect(body).toContain('dependency="postgres"');
  });

  it("tolerates OpenTelemetry exporter startup failure without throwing", async () => {
    await expect(
      startOpenTelemetry({
        enabled: true,
        serviceName: "flowledger-test",
        serviceVersion: "0.1.0",
        otlpEndpoint: "http://127.0.0.1:1",
        sampleRatio: 1,
      }),
    ).resolves.toBeUndefined();
    await shutdownOpenTelemetry();
  });
});
