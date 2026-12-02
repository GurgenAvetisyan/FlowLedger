import { csrfSync } from "csrf-sync";
import type express from "express";
import session from "express-session";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { createLogger } from "../../logger.js";
import { HttpError } from "../../middleware/errors.js";
import { configureInsightsRoutes } from "./routes.js";
import type { InsightsAccessResult } from "./repository.js";
import { InsightsTelemetry } from "./telemetry.js";

const ORIGIN = "http://localhost:4173";
const USER_ID = "00000000-0000-4000-8000-000000000010";
const MERCHANT_ID = "00000000-0000-4000-8000-000000000020";
const OTHER_MERCHANT_ID = "00000000-0000-4000-8000-000000000099";

function buildRouteTestApp(options: {
  role?: "owner" | "admin" | "viewer";
  suspended?: boolean;
  rateLimitMax?: number;
}) {
  const csrf = csrfSync();
  const telemetry = new InsightsTelemetry("rules");
  let callCount = 0;

  const sampleContext = {
    contextSchemaVersion: "1.0",
    promptTemplateVersion: "2026-12-02.v3",
    merchantId: MERCHANT_ID,
    currency: "USD" as const,
    sourceDataAt: "2026-12-02T10:00:00.000Z",
    contextFingerprint: "a".repeat(64),
    analysis: {
      currency: "USD" as const,
      interval: {
        start: "2026-11-02T00:00:00.000Z",
        end: "2026-12-02T00:00:00.000Z",
        previousStart: "2026-10-03T00:00:00.000Z",
        previousEnd: "2026-11-02T00:00:00.000Z",
        durationDays: 30,
        partialCurrentDayIncluded: false,
      },
      isEmptyDataset: false,
      grossRevenueMinor: "10000",
      knownFeesMinor: "300",
      netRevenueMinor: "9700",
      netRevenueComplete: true,
      pendingFeePayments: 0,
      totalPayments: 1,
      successfulPayments: 1,
      failedPayments: 0,
      pendingPayments: 0,
      outstandingPendingVolumeMinor: "0",
      successRate: 100,
      failureRate: 0,
      averageSuccessfulValueMinor: "10000",
      previousPeriod: {
        grossRevenueMinor: "0",
        knownFeesMinor: "0",
        netRevenueMinor: "0",
        netRevenueComplete: true,
        pendingFeePayments: 0,
        totalPayments: 0,
        successfulPayments: 0,
        failedPayments: 0,
        pendingPayments: 0,
        successRate: null,
      },
      changes: {
        grossRevenueDeltaMinor: "10000",
        grossRevenueChangePercent: null,
        totalPaymentsDelta: 1,
        totalPaymentsChangePercent: null,
        successRateChangePp: null,
      },
      investigationRequiredCryptoCount: 0,
      providerBreakdown: [],
    },
    anomalies: [],
    insights: [],
    facts: [
      {
        id: "revenue.current",
        metricType: "gross_revenue",
        value: "10000",
        displayValue: "$100.00",
        unit: "usd_minor" as const,
        currency: "USD" as const,
        period: {
          start: "2026-11-02T00:00:00.000Z",
          end: "2026-12-02T00:00:00.000Z",
          previousStart: "2026-10-03T00:00:00.000Z",
          previousEnd: "2026-11-02T00:00:00.000Z",
        },
        comparisonValue: "0",
        changeValue: "10000",
        availability: "available" as const,
        methodology: "Test",
        provider: null,
        sourceTimestamp: "2026-12-02T10:00:00.000Z",
      },
    ],
  };

  const sampleNarrative = {
    status: "answered" as const,
    providerMode: "rules" as const,
    authoritativeProvider: "rules" as const,
    isLlmGenerated: false,
    fallbackUsed: false,
    fallbackReason: null,
    model: null,
    category: "revenue_overview" as const,
    claimIds: ["revenue_recorded" as const],
    summary: "Gross revenue is $100.00.",
    modelNote: null,
    sections: [],
    evidenceFactIds: ["revenue.current"],
    recommendationIds: ["no_immediate_action" as const],
    suggestedActions: ["Continue monitoring."],
    dataLimitations: [],
    disclaimer: "Deterministic rules-based analysis (not LLM-generated).",
    generatedAt: "2026-12-02T10:00:00.000Z",
    contextFingerprint: "a".repeat(64),
    contextSchemaVersion: "1.0",
    promptTemplateVersion: "2026-12-02.v3",
    usage: null,
  };

  const role = options.role ?? "owner";
  const accessCheck = (merchantId: string): InsightsAccessResult<never> | "ok" => {
    if (merchantId !== MERCHANT_ID) return { access: "not_found" };
    if (options.suspended) return { access: "suspended" };
    return "ok";
  };

  const app = createApp({
    readiness: { postgres: async () => undefined, redis: async () => undefined },
    logger: createLogger("silent"),
    corsOrigins: [ORIGIN],
    configureRoutes: (router) => {
      router.use(
        session({
          secret: "route-test-secret-with-at-least-32-characters",
          resave: false,
          saveUninitialized: false,
        }),
      );
      router.post("/test/login", (req, res) => {
        req.session.userId = USER_ID;
        res.json({ ok: true });
      });
      router.get("/test/csrf", (req, res) => {
        res.json({ csrfToken: csrf.generateToken(req) });
      });
      configureInsightsRoutes(router as unknown as express.Router, {
        csrf,
        allowedOrigins: new Set([ORIGIN]),
        telemetry,
        rateLimiter: {
          consume: async () => {
            callCount += 1;
            if (options.rateLimitMax && callCount > options.rateLimitMax) {
              throw new HttpError(429, "Too many financial insights requests");
            }
          },
        },
        service: {
          getOverview: async (_uid, mid) => {
            const check = accessCheck(mid);
            if (check !== "ok") return check;
            return {
              access: "authorized",
              role,
              value: {
                context: sampleContext,
                narrative: sampleNarrative,
                freshness: {
                  sourceDataAt: "2026-12-02T10:00:00.000Z",
                  generatedAt: "2026-12-02T10:00:00.000Z",
                  expiresAt: "2026-12-02T10:05:00.000Z",
                  cacheHit: false,
                  stale: false,
                },
              },
            };
          },
          getStatus: async (_uid, mid) => {
            const check = accessCheck(mid);
            if (check !== "ok") return check;
            return {
              access: "authorized",
              role,
              value: {
                merchantId: MERCHANT_ID,
                configuredProvider: "rules",
                model: null,
                providerAvailable: true,
                providerReason: null,
                snapshotStatus: "ready",
                lastSourceDataAt: "2026-12-02T10:00:00.000Z",
                lastGeneratedAt: "2026-12-02T10:00:00.000Z",
                lastExpiresAt: "2026-12-02T10:05:00.000Z",
                queueHealthy: true,
                metrics: {
                  requestsTotal: 1,
                  cacheHits: 0,
                  cacheMisses: 1,
                  validationFailures: 0,
                  fallbackCount: 0,
                  rateLimitRejections: 0,
                  backgroundRefreshes: 0,
                },
              },
            };
          },
          requestRefresh: async (_uid, mid) => {
            const check = accessCheck(mid);
            if (check !== "ok") return check;
            if (role !== "owner" && role !== "admin") return { access: "forbidden" };
            return {
              access: "authorized",
              role,
              value: {
                queued: true,
                mode: "async",
                snapshotStatus: "pending",
                jobId: "job-1",
                contextFingerprint: "a".repeat(64),
                generatedAt: null,
              },
            };
          },
          askQuestion: async (_uid, mid) => {
            const check = accessCheck(mid);
            if (check !== "ok") return check;
            return {
              access: "authorized",
              role,
              value: {
                merchantId: MERCHANT_ID,
                currency: "USD",
                interval: sampleContext.analysis.interval,
                facts: sampleContext.facts,
                anomalies: [],
                insights: [],
                narrative: sampleNarrative,
                freshness: {
                  sourceDataAt: "2026-12-02T10:00:00.000Z",
                  generatedAt: "2026-12-02T10:00:00.000Z",
                  expiresAt: "2026-12-02T10:01:00.000Z",
                  cacheHit: false,
                  stale: false,
                },
              },
            };
          },
        } as never,
      });
    },
  });

  return { app, telemetry };
}

describe("insights routes authorization, CSRF, and rate limiting", () => {
  it("enforces authentication, cross-merchant 404 isolation, viewer restrictions, CSRF, and no-store caching", async () => {
    const { app } = buildRouteTestApp({ role: "viewer" });
    const unauth = await request(app).get(`/api/v1/merchants/${MERCHANT_ID}/insights`);
    expect(unauth.status).toBe(401);

    const agent = request.agent(app);
    await agent.post("/test/login").expect(200);
    const csrfRes = await agent.get("/test/csrf").expect(200);
    const csrfToken = csrfRes.body.csrfToken as string;

    // Cross-merchant returns 404
    await agent.get(`/api/v1/merchants/${OTHER_MERCHANT_ID}/insights`).expect(404);

    // Authorized member gets private, no-store overview
    const ok = await agent.get(`/api/v1/merchants/${MERCHANT_ID}/insights`).expect(200);
    expect(ok.headers["cache-control"]).toBe("private, no-store");
    expect(ok.body.narrative.isLlmGenerated).toBe(false);

    // Missing CSRF rejected with 403
    await agent
      .post(`/api/v1/merchants/${MERCHANT_ID}/insights/ask`)
      .set("Origin", ORIGIN)
      .send({ question: "How much revenue?" })
      .expect(403);

    // Untrusted origin rejected with 403
    await agent
      .post(`/api/v1/merchants/${MERCHANT_ID}/insights/ask`)
      .set("Origin", "https://evil.example")
      .set("x-csrf-token", csrfToken)
      .send({ question: "How much revenue?" })
      .expect(403);

    // Viewer can ask read-only questions, but cannot trigger refresh
    await agent
      .post(`/api/v1/merchants/${MERCHANT_ID}/insights/ask`)
      .set("Origin", ORIGIN)
      .set("x-csrf-token", csrfToken)
      .send({ question: "How much revenue?" })
      .expect(200);

    await agent
      .post(`/api/v1/merchants/${MERCHANT_ID}/insights/refresh`)
      .set("Origin", ORIGIN)
      .set("x-csrf-token", csrfToken)
      .send({ preset: "30d" })
      .expect(403);
  });

  it("enforces suspended merchant 403 and rate-limit 429 telemetry", async () => {
    const suspended = buildRouteTestApp({ suspended: true });
    const agentSuspended = request.agent(suspended.app);
    await agentSuspended.post("/test/login").expect(200);
    await agentSuspended.get(`/api/v1/merchants/${MERCHANT_ID}/insights`).expect(403);

    const limited = buildRouteTestApp({ rateLimitMax: 1 });
    const agentLimited = request.agent(limited.app);
    await agentLimited.post("/test/login").expect(200);
    await agentLimited.get(`/api/v1/merchants/${MERCHANT_ID}/insights`).expect(200);
    await agentLimited.get(`/api/v1/merchants/${MERCHANT_ID}/insights`).expect(429);
    expect(limited.telemetry.snapshot().rateLimitRejections).toBe(1);
  });
});
