import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { OperationalEvidence } from "@flowledger/shared";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  publishWorkerHealthToRedis,
  readAllWorkerHeartbeatsFromRedis,
  type WorkerHealthSnapshot,
} from "../jobs/health.js";
import { evaluateOperationalClaims } from "./claims.js";
import { runBoundedOperationsAgentLoop } from "./executor.js";
import { OpenAiCompatibleOperationsProvider } from "./providers/openai-provider.js";
import { validateAndGroundModelReport } from "./report-validator.js";
import { RecentErrorRing } from "./tools/collectors.js";
import { OperationsToolRegistry } from "./tools/registry.js";
import type { OperationsAgentProvider, ToolAuthorizationScope } from "./types.js";

const SCOPES: ReadonlySet<ToolAuthorizationScope> = new Set(["platform:operations:read"]);
const INV_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_INV_ID = "22222222-2222-4222-8222-222222222222";
const OP_ID = "33333333-3333-4333-8333-333333333333";

function makeEvidence(overrides: Partial<OperationalEvidence>): OperationalEvidence {
  return {
    id: "ev_get_service_health_1",
    investigationId: INV_ID,
    toolName: "get_service_health",
    collectedAt: new Date().toISOString(),
    scope: "platform:services",
    availability: "available",
    source: "Runtime probes",
    freshness: "live_probe",
    limitations: [],
    summary: "API=healthy, PostgreSQL=healthy, Redis=healthy, Worker=healthy",
    data: {
      api: "healthy",
      postgres: "healthy",
      redis: "healthy",
      worker: { status: "healthy", heartbeatAgeSeconds: 3 },
    },
    ...overrides,
  };
}

describe("Operations Agent reliability, grounding, and security regression suite", () => {
  const serversToClose: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const server = serversToClose.pop();
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  async function startMockServer(
    handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
  ): Promise<string> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    serversToClose.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  describe("Section 4: Active operator authorization revocation mid-investigation", () => {
    it("denies subsequent tool calls and terminates with authorization_revoked when revoked mid-run", async () => {
      let authorized = true;
      let executedToolCalls = 0;

      const registry = new OperationsToolRegistry();
      registry.register({
        name: "get_service_health",
        description: "Health",
        inputSchema: z.object({}).strict(),
        outputSchema: z.record(z.string(), z.unknown()),
        jsonSchemaParameters: { type: "object", properties: {}, additionalProperties: false },
        requiredScope: "platform:operations:read",
        timeoutMs: 2_000,
        maxOutputBytes: 4_096,
        evidenceClassification: "service_health",
        execute: async () => {
          executedToolCalls += 1;
          // Operator access is revoked immediately after the first tool completes.
          authorized = false;
          return {
            scope: "platform:services",
            availability: "available",
            source: "probe",
            freshness: "live_probe",
            limitations: [],
            summary: "healthy",
            data: {
              api: "healthy",
              postgres: "healthy",
              redis: "healthy",
              worker: { status: "healthy" },
            },
          };
        },
      });
      registry.register({
        name: "get_queue_metrics",
        description: "Queues",
        inputSchema: z.object({}).strict(),
        outputSchema: z.record(z.string(), z.unknown()),
        jsonSchemaParameters: { type: "object", properties: {}, additionalProperties: false },
        requiredScope: "platform:operations:read",
        timeoutMs: 2_000,
        maxOutputBytes: 4_096,
        evidenceClassification: "queue_metrics",
        execute: async () => {
          executedToolCalls += 1;
          return {
            scope: "platform:queues",
            availability: "available",
            source: "bullmq",
            freshness: "live_probe",
            limitations: [],
            summary: "queues",
            data: { queues: {} },
          };
        },
      });

      const provider: OperationsAgentProvider = {
        mode: "ollama",
        model: "qwen2.5:7b",
        isLlm: true,
        nextTurn: async ({ iteration }) => {
          if (iteration === 1) {
            return {
              kind: "tool_calls",
              toolCalls: [
                { id: "c1", name: "get_service_health", arguments: {} },
                { id: "c2", name: "get_queue_metrics", arguments: {} },
              ],
              latencyMs: 5,
              model: "qwen2.5:7b",
              providerOutcome: "ok",
            };
          }
          return {
            kind: "final_report",
            rawText: JSON.stringify({
              claimIds: ["services_healthy"],
              evidenceIds: ["ev_get_service_health_1"],
            }),
            latencyMs: 5,
            model: "qwen2.5:7b",
            providerOutcome: "ok",
          };
        },
      };

      const result = await runBoundedOperationsAgentLoop({
        investigationId: INV_ID,
        operatorUserId: OP_ID,
        question: "Check service health and queue metrics",
        budget: {
          maxIterations: 4,
          maxToolCalls: 6,
          maxParallelTools: 2,
          timeoutMs: 10_000,
          maxContextBytes: 32_000,
          maxToolOutputBytes: 8_192,
        },
        provider,
        registry,
        grantedScopes: SCOPES,
        signal: new AbortController().signal,
        isAuthorizedOperator: async () => authorized,
      });

      expect(result.status).toBe("failed");
      expect(result.terminationReason).toBe("authorization_revoked");
      expect(result.report).toBeNull();
      // Second tool call MUST NOT execute after revocation; late output from first tool was discarded too.
      expect(executedToolCalls).toBe(1);
      expect(result.evidence).toHaveLength(0);
    });
  });

  describe("Section 6 & 9: Cloud OpenAI-compatible protocol, real HTTP AbortSignal cancellation, and operational privacy", () => {
    it("correlates multiple tool_call_ids, handles malformed JSON arguments, and transmits zero secrets/PII", async () => {
      const receivedRequests: Array<{
        authHeader: string | undefined;
        body: Record<string, unknown>;
      }> = [];
      let turnCounter = 0;

      const baseUrl = await startMockServer((req, body, res) => {
        turnCounter += 1;
        receivedRequests.push({
          authHeader: req.headers.authorization,
          body: JSON.parse(body) as Record<string, unknown>,
        });
        res.setHeader("Content-Type", "application/json");
        if (turnCounter === 1) {
          res.end(
            JSON.stringify({
              model: "gpt-mock-ops",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_health_01",
                        type: "function",
                        function: { name: "get_service_health", arguments: "{}" },
                      },
                      {
                        id: "call_errors_02",
                        type: "function",
                        function: { name: "get_recent_errors", arguments: "{not-valid-json" },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }
        if (turnCounter === 2) {
          res.end(
            JSON.stringify({
              model: "gpt-mock-ops",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_errors_03",
                        type: "function",
                        function: {
                          name: "get_recent_errors",
                          arguments: '{"window":"1h","limit":5}',
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            model: "gpt-mock-ops",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    title: "Operational Status Verification",
                    executiveSummary:
                      "Observed core runtime services are healthy while sanitized recent errors were inspected with partial log coverage.",
                    findings: [
                      { claimId: "services_healthy", evidenceIds: ["ev_get_service_health_1"] },
                    ],
                    evidenceIds: ["ev_get_service_health_1", "ev_get_recent_errors_3"],
                  }),
                },
              },
            ],
          }),
        );
      });

      const errorRing = new RecentErrorRing(20);
      errorRing.record({
        category: "provider_error",
        code: "WEBHOOK_FAIL",
        service: "api",
        message:
          "Failed for alice@customer.example with Bearer secret_token_12345678 sk_test_1234567890abcdef whsec_1234567890abcdef postgresql://user:pass@db:5432/prod redis://:pw@redis:6379/0 0x" +
          "a".repeat(64) +
          " simtok_abcdefgh1234 cs_test_abcdefgh1234",
      });

      const registry = new OperationsToolRegistry();
      registry.register({
        name: "get_service_health",
        description: "Health",
        inputSchema: z.object({}).strict(),
        outputSchema: z.record(z.string(), z.unknown()),
        jsonSchemaParameters: { type: "object", properties: {}, additionalProperties: false },
        requiredScope: "platform:operations:read",
        timeoutMs: 2_000,
        maxOutputBytes: 4_096,
        evidenceClassification: "service_health",
        execute: async () => ({
          scope: "platform:services",
          availability: "available",
          source: "probe",
          freshness: "live_probe",
          limitations: [],
          summary: "API=healthy, PostgreSQL=healthy, Redis=healthy, Worker=healthy",
          data: {
            api: "healthy",
            postgres: "healthy",
            redis: "healthy",
            worker: { status: "healthy", heartbeatAgeSeconds: 2 },
          },
        }),
      });
      registry.register({
        name: "get_recent_errors",
        description: "Recent errors",
        inputSchema: z
          .object({
            window: z.enum(["1h", "24h", "7d"]).default("24h"),
            limit: z.number().int().min(1).max(20).default(10),
          })
          .strict(),
        outputSchema: z.record(z.string(), z.unknown()),
        jsonSchemaParameters: { type: "object", properties: {}, additionalProperties: false },
        requiredScope: "platform:operations:read",
        timeoutMs: 2_000,
        maxOutputBytes: 4_096,
        evidenceClassification: "recent_errors",
        execute: async () => ({
          scope: "platform:errors",
          availability: "partial",
          source: "ring",
          freshness: "live_query",
          limitations: ["Coverage is partial."],
          summary: "Observed 1 sanitized error",
          data: {
            coverage: "partial",
            totalErrorsObserved: 1,
            errors: errorRing.listSince(0),
          },
        }),
      });

      const provider = new OpenAiCompatibleOperationsProvider({
        baseUrl,
        apiKey: "test-only-local-mock-key",
        model: "gpt-mock-ops",
        timeoutMs: 5_000,
      });

      const result = await runBoundedOperationsAgentLoop({
        investigationId: INV_ID,
        operatorUserId: OP_ID,
        question: "Check service health and recent errors",
        budget: {
          maxIterations: 6,
          maxToolCalls: 8,
          maxParallelTools: 2,
          timeoutMs: 10_000,
          maxContextBytes: 48_000,
          maxToolOutputBytes: 12_288,
        },
        provider,
        registry,
        grantedScopes: SCOPES,
        signal: new AbortController().signal,
      });

      expect(result.status).toBe("completed");
      expect(result.isLlmGenerated).toBe(true);
      expect(result.usage.toolCallsExecuted).toBe(2);
      expect(result.usage.toolCallsRejected).toBe(1);
      expect(receivedRequests).toHaveLength(3);

      // Verify tool_call_id correlation in turn 2 messages
      const turn2Messages = receivedRequests[1]!.body.messages as Array<Record<string, unknown>>;
      const toolMsgs = turn2Messages.filter((m) => m.role === "tool");
      expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(["call_health_01", "call_errors_02"]);

      // Verify zero secrets or customer emails leaked into outbound cloud payloads
      const serializedPayloads = JSON.stringify(receivedRequests.map((r) => r.body));
      expect(serializedPayloads).not.toContain("alice@customer.example");
      expect(serializedPayloads).not.toContain("secret_token_12345678");
      expect(serializedPayloads).not.toContain("sk_test_1234567890abcdef");
      expect(serializedPayloads).not.toContain("whsec_1234567890abcdef");
      expect(serializedPayloads).not.toContain("postgresql://user:pass");
      expect(serializedPayloads).not.toContain("redis://:pw@redis");
      expect(serializedPayloads).not.toContain("0x" + "a".repeat(64));
      expect(serializedPayloads).not.toContain("simtok_abcdefgh1234");
      expect(serializedPayloads).not.toContain("cs_test_abcdefgh1234");
      expect(serializedPayloads).toContain("[REDACTED]");
      expect(serializedPayloads).toContain("[REDACTED_EMAIL]");
    });

    it("cancels an in-flight slow provider HTTP request promptly via AbortSignal", async () => {
      let serverSawClose = false;
      let resolveRequestStarted!: () => void;
      const requestStarted = new Promise<void>((resolve) => {
        resolveRequestStarted = resolve;
      });
      let resolveConnectionClosed!: () => void;
      const connectionClosed = new Promise<void>((resolve) => {
        resolveConnectionClosed = resolve;
      });

      // Use a dedicated server so close detection is armed when headers arrive,
      // not only after the request body `end` event (which races with abort).
      const server = createServer((req, res) => {
        const markClosed = () => {
          if (serverSawClose) return;
          serverSawClose = true;
          resolveConnectionClosed();
        };
        req.on("aborted", markClosed);
        req.on("close", markClosed);
        resolveRequestStarted();

        req.on("data", () => undefined);
        req.on("end", () => {
          const slow = setTimeout(() => {
            if (!res.writableEnded) {
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
            }
          }, 10_000);
          slow.unref();
        });
      });
      serversToClose.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const provider = new OpenAiCompatibleOperationsProvider({
        baseUrl,
        apiKey: "test-only-local-mock-key",
        model: "gpt-mock-slow",
        timeoutMs: 10_000,
      });

      const controller = new AbortController();
      const started = Date.now();

      const loopPromise = runBoundedOperationsAgentLoop({
        investigationId: INV_ID,
        operatorUserId: OP_ID,
        question: "Check service health",
        budget: {
          maxIterations: 4,
          maxToolCalls: 4,
          maxParallelTools: 2,
          timeoutMs: 10_000,
          maxContextBytes: 32_000,
          maxToolOutputBytes: 8_192,
        },
        provider,
        registry: new OperationsToolRegistry(),
        grantedScopes: SCOPES,
        signal: controller.signal,
      });

      await Promise.race([
        requestStarted,
        new Promise<never>((_, reject) => {
          setTimeout(
            () =>
              reject(new Error("Timed out waiting for provider HTTP request to reach mock server")),
            2_000,
          );
        }),
      ]);
      controller.abort();

      const result = await loopPromise;

      await Promise.race([
        connectionClosed,
        new Promise<never>((_, reject) => {
          setTimeout(
            () => reject(new Error("Timed out waiting for aborted HTTP connection close")),
            2_000,
          );
        }),
      ]);

      const elapsedMs = Date.now() - started;
      expect(result.status).toBe("cancelled");
      expect(result.terminationReason).toBe("cancelled");
      expect(result.report).toBeNull();
      expect(elapsedMs).toBeLessThan(2_000);
      expect(serverSawClose).toBe(true);
    });
  });

  describe("Section 8: Claim-specific evidence binding, contradictions, staleness, and narrative grounding", () => {
    const baseCtx = {
      investigationId: INV_ID,
      question: "Investigate platform health",
      configuredProvider: "ollama" as const,
      model: "qwen2.5:7b",
      completionStatus: "completed" as const,
      terminationReason: "model_finalized" as const,
    };

    it("accepts a valid claim bound to its specific supporting evidence", () => {
      const evHealth = makeEvidence({ id: "ev_get_service_health_1" });
      const res = validateAndGroundModelReport(
        JSON.stringify({
          title: "Healthy Core Services",
          executiveSummary: "Observed API, PostgreSQL, Redis, and worker heartbeat are healthy.",
          findings: [{ claimId: "services_healthy", evidenceIds: ["ev_get_service_health_1"] }],
          evidenceIds: ["ev_get_service_health_1"],
        }),
        { ...baseCtx, evidence: [evHealth] },
      );
      expect(res.ok).toBe(true);
    });

    it("rejects a valid claim citing unrelated evidence (even when supported elsewhere)", () => {
      const evHealth = makeEvidence({
        id: "ev_get_service_health_1",
        data: {
          api: "degraded",
          postgres: "healthy",
          redis: "unavailable",
          worker: { status: "healthy" },
        },
      });
      const evDeploy = makeEvidence({
        id: "ev_get_deployment_info_2",
        toolName: "get_deployment_info",
        data: { appVersion: "0.1.0", nodeEnv: "test" },
      });

      const res = validateAndGroundModelReport(
        JSON.stringify({
          findings: [{ claimId: "redis_unavailable", evidenceIds: ["ev_get_deployment_info_2"] }],
          evidenceIds: ["ev_get_deployment_info_2"],
        }),
        { ...baseCtx, evidence: [evHealth, evDeploy] },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("unrelated_evidence_for_claim");
    });

    it("rejects evidence belonging to a different investigation", () => {
      const foreignEv = makeEvidence({
        id: "ev_get_service_health_1",
        investigationId: OTHER_INV_ID,
      });
      const res = validateAndGroundModelReport(
        JSON.stringify({
          claimIds: ["services_healthy"],
          evidenceIds: ["ev_get_service_health_1"],
        }),
        { ...baseCtx, evidence: [foreignEv] },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("cross_investigation_evidence");
    });

    it("rejects unknown evidence IDs", () => {
      const evHealth = makeEvidence({ id: "ev_get_service_health_1" });
      const res = validateAndGroundModelReport(
        JSON.stringify({
          claimIds: ["services_healthy"],
          evidenceIds: ["ev_invented_999"],
        }),
        { ...baseCtx, evidence: [evHealth] },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("fabricated_evidence_reference");
    });

    it("rejects stale observations presented as current health", () => {
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1_000).toISOString();
      const staleEv = makeEvidence({
        id: "ev_get_service_health_1",
        collectedAt: tenMinutesAgo,
      });
      const claims = evaluateOperationalClaims([staleEv]);
      expect(claims.get("services_healthy")?.supported).toBe(false);
      expect(claims.get("insufficient_evidence")?.supported).toBe(true);

      const res = validateAndGroundModelReport(
        JSON.stringify({
          executiveSummary: "All services are currently healthy with no issues.",
          claimIds: ["insufficient_evidence"],
          evidenceIds: ["ev_get_service_health_1"],
        }),
        { ...baseCtx, evidence: [staleEv] },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("stale_observation_presented_as_current");
    });

    it("detects contradictory observations collected at different timestamps and blocks healthy status", () => {
      const t1 = makeEvidence({
        id: "ev_get_service_health_1",
        collectedAt: new Date(Date.now() - 10_000).toISOString(),
        data: {
          api: "degraded",
          postgres: "healthy",
          redis: "unavailable",
          worker: { status: "healthy" },
        },
      });
      const t2 = makeEvidence({
        id: "ev_get_service_health_2",
        collectedAt: new Date().toISOString(),
        data: {
          api: "healthy",
          postgres: "healthy",
          redis: "healthy",
          worker: { status: "healthy" },
        },
      });
      const claims = evaluateOperationalClaims([t1, t2]);
      expect(claims.get("services_healthy")?.supported).toBe(false);
      expect(claims.get("insufficient_evidence")?.supported).toBe(true);
      expect(claims.get("insufficient_evidence")?.statement).toContain("Contradictory redis");
    });

    it("rejects partial evidence presented as complete system coverage", () => {
      const partialErr = makeEvidence({
        id: "ev_get_recent_errors_1",
        toolName: "get_recent_errors",
        availability: "partial",
        data: { totalErrorsObserved: 0, errors: [] },
      });
      const res = validateAndGroundModelReport(
        JSON.stringify({
          executiveSummary: "Complete system health and full log coverage confirmed.",
          claimIds: ["insufficient_evidence"],
          evidenceIds: ["ev_get_recent_errors_1"],
        }),
        { ...baseCtx, evidence: [partialErr] },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("partial_presented_as_complete");
    });

    it("rejects ungrounded causal conclusions, invented confidence, and unsupported prose in modelNote", () => {
      const evHealth = makeEvidence({ id: "ev_get_service_health_1" });

      const causal = validateAndGroundModelReport(
        JSON.stringify({
          executiveSummary: "Queue delay was directly caused by a bad deploy.",
          claimIds: ["services_healthy"],
          evidenceIds: ["ev_get_service_health_1"],
        }),
        { ...baseCtx, evidence: [evHealth] },
      );
      expect(causal.ok).toBe(false);
      if (!causal.ok) expect(causal.reason).toBe("ungrounded_causal_conclusion");

      const conf = validateAndGroundModelReport(
        JSON.stringify({
          executiveSummary: "We have 94% confidence that services are healthy.",
          claimIds: ["services_healthy"],
          evidenceIds: ["ev_get_service_health_1"],
        }),
        { ...baseCtx, evidence: [evHealth] },
      );
      expect(conf.ok).toBe(false);
      if (!conf.ok) expect(conf.reason).toBe("invented_confidence_percentage");

      const badNote = validateAndGroundModelReport(
        JSON.stringify({
          claimIds: ["services_healthy"],
          evidenceIds: ["ev_get_service_health_1"],
          modelNote: "Note: Redis is down and experiencing a Redis outage right now.",
        }),
        { ...baseCtx, evidence: [evHealth] },
      );
      expect(badNote.ok).toBe(false);
      if (!badNote.ok) expect(badNote.reason).toBe("unsupported_narrative_assertion");
    });
  });

  describe("Section 10: Multi-worker Redis heartbeat identity isolation", () => {
    it("stores distinct worker identities without overwriting each other", async () => {
      const scalarStore = new Map<string, string>();
      const hashStore = new Map<string, Record<string, string>>();
      const mockRedis = {
        set: async (k: string, v: string) => {
          scalarStore.set(k, v);
          return "OK";
        },
        get: async (k: string) => scalarStore.get(k) ?? null,
        hset: async (k: string, f: string, v: string) => {
          const cur = hashStore.get(k) ?? {};
          cur[f] = v;
          hashStore.set(k, cur);
          return 1;
        },
        expire: async () => 1,
        hgetall: async (k: string) => hashStore.get(k) ?? {},
      };

      const nowIso = new Date().toISOString();
      const staleIso = new Date(Date.now() - 90_000).toISOString();
      const workerA: WorkerHealthSnapshot = {
        workerId: "worker-a:101",
        status: "ready",
        startedAt: nowIso,
        updatedAt: nowIso,
        pid: 101,
        lastSuccessfulSweepAt: nowIso,
        queue: { waiting: 0, active: 0, failed: 0, delayed: 0 },
      };
      const workerB: WorkerHealthSnapshot = {
        workerId: "worker-b:102",
        status: "ready",
        startedAt: staleIso,
        updatedAt: staleIso,
        pid: 102,
        lastSuccessfulSweepAt: null,
        queue: { waiting: 0, active: 0, failed: 0, delayed: 0 },
      };

      await publishWorkerHealthToRedis(mockRedis, workerA);
      await publishWorkerHealthToRedis(mockRedis, workerB);

      const all = await readAllWorkerHeartbeatsFromRedis(mockRedis);
      expect(all).toHaveLength(2);
      expect(all.map((w) => w.workerId).sort()).toEqual(["worker-a:101", "worker-b:102"]);
    });
  });
});
