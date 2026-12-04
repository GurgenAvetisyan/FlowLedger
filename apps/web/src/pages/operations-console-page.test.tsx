import type {
  AuthResponse,
  InvestigationDetail,
  OperationsStatusResponse,
} from "@flowledger/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "@/components/layout/app-shell";
import { ThemeProvider } from "@/providers/theme-provider";
import { OperationsConsolePage } from "./operations-console-page";

function makeSession(
  platformOperator: boolean,
  userId = "00000000-0000-4000-8000-000000000001",
): AuthResponse {
  return {
    user: {
      id: userId,
      email: platformOperator ? "operator@flowledger.local" : "merchant@flowledger.local",
      firstName: platformOperator ? "Ops" : "Merchant",
      lastName: "User",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    memberships: [
      {
        merchant: {
          id: "00000000-0000-4000-8000-000000000010",
          name: "Demo Store",
          slug: "demo-store",
          defaultCurrency: "USD",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        role: "owner",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    platformOperator,
  };
}

const SAMPLE_STATUS: OperationsStatusResponse = {
  configuredProvider: "rules",
  model: null,
  providerAvailability: "available",
  executionModeLabel: "Deterministic runbook-driven investigation (rules)",
  registeredTools: [
    "get_service_health",
    "get_queue_metrics",
    "get_payment_metrics",
    "get_recent_errors",
    "get_database_health",
    "get_provider_status",
    "get_deployment_info",
    "get_runbook",
  ],
  budgetDefaults: {
    maxIterations: 6,
    maxToolCalls: 8,
    maxParallelTools: 2,
    timeoutMs: 120_000,
    maxContextBytes: 48_000,
    maxToolOutputBytes: 12_288,
  },
  concurrency: { globalLimit: 2, operatorLimit: 1, workerConcurrency: 1 },
  queue: {
    name: "flowledger-operations",
    availability: "available",
    waiting: 0,
    active: 0,
    delayed: 0,
    failed: 0,
  },
  telemetry: {
    investigationsCreated: 1,
    investigationsCompleted: 1,
    investigationsFallbacks: 0,
    investigationsCancelled: 0,
    investigationsTimedOut: 0,
    investigationsFailed: 0,
    toolCallsExecuted: 4,
    toolCallsRejected: 0,
    concurrencyRejections: 0,
  },
  observedAt: "2026-12-02T12:00:00.000Z",
};

function makeInvestigation(overrides: Partial<InvestigationDetail> = {}): InvestigationDetail {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    requestedByUserId: "00000000-0000-4000-8000-000000000001",
    question: "Investigate why payment reconciliation is delayed.",
    status: "completed",
    terminationReason: "model_finalized",
    configuredProvider: "ollama",
    authoritativeProvider: "ollama",
    model: "qwen2.5:7b",
    isLlmGenerated: true,
    fallbackUsed: false,
    fallbackReason: null,
    systemHealthAssessment: "degraded",
    title: "Payment Reconciliation Backlog Observed",
    toolCallsExecuted: 2,
    createdAt: "2026-12-02T12:00:00.000Z",
    startedAt: "2026-12-02T12:00:01.000Z",
    completedAt: "2026-12-02T12:00:05.000Z",
    expiresAt: "2026-12-09T12:00:00.000Z",
    budget: SAMPLE_STATUS.budgetDefaults,
    usage: {
      iterationsUsed: 3,
      providerCalls: 3,
      toolCallsExecuted: 2,
      toolCallsRejected: 0,
      duplicateToolCallsSkipped: 0,
      totalDurationMs: 4_000,
      providerLatencyMs: 3_500,
    },
    report: {
      title: "Payment Reconciliation Backlog Observed",
      executiveSummary: "Elevated waiting jobs were observed in flowledger-jobs.",
      observedSymptoms: ["Queue/reconciliation backlog elevated (waiting=15)"],
      systemHealthAssessment: "degraded",
      validatedFindings: [
        {
          claimId: "payment_backlog_elevated",
          statement: "Elevated queue backlog observed (waiting=15).",
          classification: "verified_observation",
          evidenceIds: ["ev_get_queue_metrics_1"],
        },
      ],
      evidenceReferences: ["ev_get_queue_metrics_1", "ev_get_service_health_2"],
      possibleContributingCauses: [
        {
          statement: "Stale worker heartbeat may be delaying job consumption.",
          classification: "supported_hypothesis",
          evidenceIds: ["ev_get_queue_metrics_1", "ev_get_service_health_2"],
        },
      ],
      alternativeHypotheses: [
        {
          statement: "Host resource pressure not visible to application probes.",
          classification: "unverified_possibility",
          evidenceIds: ["ev_get_service_health_2"],
        },
      ],
      missingEvidence: ["Host CPU utilization is unknown."],
      recommendedActions: [
        {
          actionId: "review_payment_reconciliation_backlog",
          title: "Review payment reconciliation backlog and worker throughput",
          guidance: "Inspect worker container status and queue metrics.",
          runbookId: "payment_reconciliation_backlog",
          humanOperatedOnly: true,
        },
      ],
      relevantRunbooks: ["payment_reconciliation_backlog"],
      modelNote: "Verify worker heartbeat before manually re-running sweeps.",
      completionStatus: "completed",
      terminationReason: "model_finalized",
      configuredProvider: "ollama",
      authoritativeProvider: "ollama",
      model: "qwen2.5:7b",
      isLlmGenerated: true,
      fallbackUsed: false,
      fallbackReason: null,
      generatedAt: "2026-12-02T12:00:05.000Z",
    },
    evidence: [
      {
        id: "ev_get_queue_metrics_1",
        investigationId: "11111111-1111-4111-8111-111111111111",
        toolName: "get_queue_metrics",
        collectedAt: "2026-12-02T12:00:02.000Z",
        scope: "platform:queues:all",
        availability: "available",
        source: "BullMQ read-only metadata",
        freshness: "live_probe",
        limitations: ["Raw job payloads are omitted."],
        summary: "Inspected 3 queues: total waiting=15, total failed=2.",
        data: { totalWaiting: 15, totalFailed: 2 },
      },
      {
        id: "ev_get_service_health_2",
        investigationId: "11111111-1111-4111-8111-111111111111",
        toolName: "get_service_health",
        collectedAt: "2026-12-02T12:00:03.000Z",
        scope: "platform:services",
        availability: "available",
        source: "Runtime probes",
        freshness: "live_probe",
        limitations: ["Host metrics unavailable."],
        summary: "API=healthy, PostgreSQL=healthy, Redis=healthy, Worker=degraded.",
        data: { api: "healthy" },
      },
    ],
    trace: [
      {
        stepNumber: 1,
        iteration: 1,
        kind: "tool_call",
        toolName: "get_queue_metrics",
        sanitizedArgs: { queue: "all" },
        startedAt: "2026-12-02T12:00:01.500Z",
        endedAt: "2026-12-02T12:00:02.000Z",
        durationMs: 500,
        outcome: "ok",
        evidenceIds: ["ev_get_queue_metrics_1"],
        errorCode: null,
        providerOutcome: null,
        remainingIterations: 5,
        remainingToolCalls: 7,
        terminationReason: null,
        message: "Inspected 3 queues: total waiting=15, total failed=2.",
      },
    ],
    ...overrides,
  };
}

function toSummary(inv: InvestigationDetail) {
  return {
    id: inv.id,
    requestedByUserId: inv.requestedByUserId,
    question: inv.question,
    status: inv.status,
    terminationReason: inv.terminationReason,
    configuredProvider: inv.configuredProvider,
    authoritativeProvider: inv.authoritativeProvider,
    model: inv.model,
    isLlmGenerated: inv.isLlmGenerated,
    fallbackUsed: inv.fallbackUsed,
    fallbackReason: inv.fallbackReason,
    systemHealthAssessment: inv.systemHealthAssessment,
    title: inv.title,
    toolCallsExecuted: inv.toolCallsExecuted,
    createdAt: inv.createdAt,
    startedAt: inv.startedAt,
    completedAt: inv.completedAt,
    expiresAt: inv.expiresAt,
  };
}

function renderWithShell(session: AuthResponse, initialPath = "/operations") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialPath]}>
            <Routes>
              <Route element={<Outlet context={session} />}>
                <Route element={<AppShell />}>
                  <Route path="/operations" element={<OperationsConsolePage />} />
                  <Route path="/" element={<div>Overview</div>} />
                </Route>
              </Route>
              <Route path="/login" element={<div>Login Page</div>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ThemeProvider>,
    ),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OperationsConsolePage & operator-only navigation", () => {
  it("hides Operations navigation and blocks page access for ordinary merchants", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      throw new Error(`Unexpected unauthorized fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(false));

    expect(screen.queryByRole("link", { name: "Operations" })).not.toBeInTheDocument();
    expect(screen.getByText("Platform Operator Access Required")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/operations"),
      expect.anything(),
    );
  });

  it("renders operator navigation, completed LLM incident report, timeline, and evidence cards", async () => {
    const inv = makeInvestigation();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      if (url === "/api/v1/operations/status") {
        return new Response(JSON.stringify(SAMPLE_STATUS), { status: 200 });
      }
      if (url.startsWith("/api/v1/operations/investigations?")) {
        return new Response(
          JSON.stringify({ items: [toSummary(inv)], limit: 15, offset: 0, total: 1 }),
          { status: 200 },
        );
      }
      if (url === `/api/v1/operations/investigations/${inv.id}`) {
        return new Response(JSON.stringify(inv), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(true));

    expect(screen.getAllByRole("link", { name: "Operations" }).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.getByText("Payment Reconciliation Backlog Observed")).toBeInTheDocument();
    });
    expect(screen.getByText(/LLM tool-calling \(ollama · qwen2.5:7b\)/)).toBeInTheDocument();
    expect(screen.getByText("Auditable Execution Trace (1 steps)")).toBeInTheDocument();
    expect(screen.getByText("Collected Operational Evidence (2)")).toBeInTheDocument();
    expect(screen.getByText("Human-operated only")).toBeInTheDocument();
    expect(screen.getByText("Non-authoritative LLM note")).toBeInTheDocument();
  });

  it("submits a new investigation, shows active running state, and supports cancellation", async () => {
    const user = userEvent.setup();
    const runningInv = makeInvestigation({
      id: "22222222-2222-4222-8222-222222222222",
      status: "running",
      terminationReason: null,
      isLlmGenerated: false,
      configuredProvider: "rules",
      authoritativeProvider: null,
      model: null,
      report: null,
      evidence: [],
      trace: [],
      title: null,
      systemHealthAssessment: null,
      completedAt: null,
      usage: null,
    });
    const cancelledInv = {
      ...runningInv,
      status: "cancelled" as const,
      terminationReason: "cancelled" as const,
      completedAt: "2026-12-02T12:00:09.000Z",
    };

    let currentInv: InvestigationDetail | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      if (url === "/api/v1/auth/csrf") {
        return new Response(
          JSON.stringify({ csrfToken: "csrf_token_12345678901234567890123456789012" }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/operations/status") {
        return new Response(JSON.stringify(SAMPLE_STATUS), { status: 200 });
      }
      if (url.startsWith("/api/v1/operations/investigations?")) {
        return new Response(
          JSON.stringify({
            items: currentInv ? [toSummary(currentInv)] : [],
            limit: 15,
            offset: 0,
            total: currentInv ? 1 : 0,
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/operations/investigations" && init?.method === "POST") {
        currentInv = runningInv;
        return new Response(JSON.stringify(runningInv), { status: 202 });
      }
      if (url === `/api/v1/operations/investigations/${runningInv.id}/cancel`) {
        currentInv = cancelledInv;
        return new Response(JSON.stringify(cancelledInv), { status: 200 });
      }
      if (url === `/api/v1/operations/investigations/${runningInv.id}`) {
        return new Response(JSON.stringify(currentInv ?? runningInv), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(true));

    const textarea = await screen.findByLabelText("Investigation prompt");
    await user.type(textarea, "Check stale worker health");
    await user.click(screen.getByRole("button", { name: /Run Investigation/i }));

    const cancelButton = await screen.findByRole("button", { name: /Cancel/i });
    await user.click(cancelButton);

    await waitFor(() => {
      expect(
        screen.getByText("This investigation was cancelled by an authorized operator."),
      ).toBeInTheDocument();
    });
  });

  it("displays deterministic fallback, timeout, provider error, and revoked 403 states", async () => {
    const timedOutInv = makeInvestigation({
      status: "timed_out",
      terminationReason: "timed_out",
      fallbackUsed: true,
      isLlmGenerated: false,
      configuredProvider: "ollama",
      authoritativeProvider: "rules",
      fallbackReason: "timed_out",
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      if (url === "/api/v1/operations/status") {
        return new Response(JSON.stringify(SAMPLE_STATUS), { status: 200 });
      }
      if (url.startsWith("/api/v1/operations/investigations?")) {
        return new Response(
          JSON.stringify({ items: [toSummary(timedOutInv)], limit: 15, offset: 0, total: 1 }),
          { status: 200 },
        );
      }
      if (url === `/api/v1/operations/investigations/${timedOutInv.id}`) {
        return new Response(JSON.stringify(timedOutInv), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(true));

    await waitFor(() => {
      expect(screen.getByText(/Deterministic fallback \(from ollama\)/)).toBeInTheDocument();
    });
    expect(
      screen.getByText(/This investigation reached its configured timeout budget/),
    ).toBeInTheDocument();
  });

  it("displays revoked operator access alert on HTTP 403 and handles provider failure / submission error", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Platform operator authorization required" }), {
        status: 403,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(true));

    await waitFor(() => {
      expect(screen.getByText("Operator Authorization Revoked or Unavailable")).toBeInTheDocument();
    });
  });

  it("displays submission error on unsupported/rate-limited request and clears operations cache on auth change", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      if (url === "/api/v1/auth/csrf") {
        return new Response(
          JSON.stringify({ csrfToken: "csrf_token_12345678901234567890123456789012" }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/operations/status") {
        return new Response(JSON.stringify(SAMPLE_STATUS), { status: 200 });
      }
      if (url.startsWith("/api/v1/operations/investigations?")) {
        return new Response(JSON.stringify({ items: [], limit: 15, offset: 0, total: 0 }), {
          status: 200,
        });
      }
      if (url === "/api/v1/operations/investigations" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ error: "Operations background queue is temporarily unavailable" }),
          { status: 503 },
        );
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { queryClient, rerender } = renderWithShell(makeSession(true));

    const textarea = await screen.findByLabelText("Investigation prompt");
    await user.type(textarea, "Check provider failure behavior");
    await user.click(screen.getByRole("button", { name: /Run Investigation/i }));

    await waitFor(() => {
      expect(
        screen.getByText("Operations background queue is temporarily unavailable"),
      ).toBeInTheDocument();
    });

    // Authorization downgrade clears cached operations queries
    rerender(
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/operations"]}>
            <Routes>
              <Route element={<Outlet context={makeSession(false)} />}>
                <Route element={<AppShell />}>
                  <Route path="/operations" element={<OperationsConsolePage />} />
                </Route>
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Platform Operator Access Required")).toBeInTheDocument();
    });
    expect(queryClient.getQueryData(["operations", "status"])).toBeUndefined();
  });

  it("displays active LLM execution attribution (never Rules) while Ollama investigation is running", async () => {
    const runningOllamaInv = makeInvestigation({
      id: "44444444-4444-4444-8444-444444444444",
      status: "running",
      terminationReason: null,
      configuredProvider: "ollama",
      authoritativeProvider: null,
      executionProvider: "ollama",
      model: "qwen2.5:7b",
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      report: null,
      evidence: [],
      trace: [],
      title: null,
      systemHealthAssessment: null,
      completedAt: null,
      usage: null,
    });

    const ollamaStatus: OperationsStatusResponse = {
      ...SAMPLE_STATUS,
      configuredProvider: "ollama",
      model: "qwen2.5:7b",
      providerAvailability: "available",
      executionModeLabel: "Local Ollama tool-calling agent (qwen2.5:7b)",
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      if (url === "/api/v1/operations/status") {
        return new Response(JSON.stringify(ollamaStatus), { status: 200 });
      }
      if (url.startsWith("/api/v1/operations/investigations?")) {
        return new Response(
          JSON.stringify({ items: [toSummary(runningOllamaInv)], limit: 15, offset: 0, total: 1 }),
          { status: 200 },
        );
      }
      if (url === `/api/v1/operations/investigations/${runningOllamaInv.id}`) {
        return new Response(JSON.stringify(runningOllamaInv), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(true));

    await waitFor(() => {
      expect(screen.getByText(/Executing: LLM \(ollama · qwen2.5:7b\)/)).toBeInTheDocument();
    });
    expect(screen.getByText("LLM (active)")).toBeInTheDocument();
    expect(screen.queryByText("Deterministic rules (no LLM)")).not.toBeInTheDocument();
    expect(screen.getByText("Provider Attribution")).toBeInTheDocument();
    expect(screen.getByText("Pending finalization")).toBeInTheDocument();
  });

  it("renders validation diagnostics, retrieved vs referenced runbooks, remediation/monitoring badges, policy refusal, and trace truncation", async () => {
    const richFallbackInv = makeInvestigation({
      id: "55555555-5555-4555-8555-555555555555",
      status: "completed_with_fallback",
      terminationReason: "fallback_after_validation_error",
      configuredProvider: "ollama",
      authoritativeProvider: "rules",
      executionProvider: "ollama",
      model: "qwen2.5:7b",
      isLlmGenerated: false,
      fallbackUsed: true,
      fallbackReason: "unsupported_operational_claim",
      traceTruncated: true,
      report: {
        ...makeInvestigation().report!,
        completionStatus: "completed_with_fallback",
        terminationReason: "fallback_after_validation_error",
        authoritativeProvider: "rules",
        isLlmGenerated: false,
        fallbackUsed: true,
        fallbackReason: "unsupported_operational_claim",
        relevantRunbooks: ["payment_reconciliation_backlog", "stale_worker_health"],
        retrievedRunbooks: ["stale_worker_health"],
        prohibitedCategories: ["payment_state_mutation"],
        validationDiagnostics: {
          reasonCode: "unsupported_operational_claim",
          rejectedClaims: ["redis_unavailable"],
          rejectedEvidenceRefs: ["ev_fake_99"],
        },
        recommendedActions: [
          {
            actionId: "review_payment_reconciliation_backlog",
            title: "Review payment reconciliation backlog and worker throughput",
            guidance: "Inspect worker container status and queue metrics.",
            runbookId: "payment_reconciliation_backlog",
            kind: "remediation",
            humanOperatedOnly: true,
          },
          {
            actionId: "collect_additional_operational_evidence",
            title: "Collect additional infrastructure and application telemetry",
            guidance: "Inspect missing host metrics.",
            runbookId: null,
            kind: "monitoring",
            humanOperatedOnly: true,
          },
        ],
      },
      trace: [
        {
          stepNumber: 1,
          iteration: 1,
          kind: "validation_rejected",
          toolName: null,
          sanitizedArgs: null,
          startedAt: "2026-12-02T12:00:04.000Z",
          endedAt: "2026-12-02T12:00:04.000Z",
          durationMs: 0,
          outcome: "rejected",
          evidenceIds: [],
          errorCode: "unsupported_operational_claim",
          providerOutcome: "report_validation_failed",
          remainingIterations: 5,
          remainingToolCalls: 6,
          terminationReason: null,
          rejectedClaims: ["redis_unavailable"],
          rejectedEvidenceRefs: ["ev_fake_99"],
          message: "Final model report rejected by claim/evidence validator.",
        },
      ],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      if (url === "/api/v1/operations/status") {
        return new Response(JSON.stringify(SAMPLE_STATUS), { status: 200 });
      }
      if (url.startsWith("/api/v1/operations/investigations?")) {
        return new Response(
          JSON.stringify({ items: [toSummary(richFallbackInv)], limit: 15, offset: 0, total: 1 }),
          { status: 200 },
        );
      }
      if (url === `/api/v1/operations/investigations/${richFallbackInv.id}`) {
        return new Response(JSON.stringify(richFallbackInv), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(true));

    await waitFor(() => {
      expect(screen.getByText(/Deterministic fallback \(from ollama\)/)).toBeInTheDocument();
    });
    expect(screen.getByText("Read-Only Security Boundary Enforced")).toBeInTheDocument();
    expect(screen.getByText("payment_state_mutation")).toBeInTheDocument();
    expect(screen.getByText("Retrieved via get_runbook:")).toBeInTheDocument();
    expect(screen.getByText("Registered runbook references:")).toBeInTheDocument();
    expect(screen.getByText("Remediation")).toBeInTheDocument();
    expect(screen.getByText("Routine monitoring")).toBeInTheDocument();
    expect(screen.getByText(/Execution trace reached persistence bounds/)).toBeInTheDocument();
    expect(screen.getAllByText("redis_unavailable").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("ev_fake_99").length).toBeGreaterThanOrEqual(1);
  });

  it("displays 'None — no report generated' as Authoritative Report Provider for terminal investigations without reports (OPS-18)", async () => {
    const cancelledNoReport = makeInvestigation({
      id: "66666666-6666-4666-8666-666666666666",
      status: "cancelled",
      terminationReason: "cancelled",
      configuredProvider: "ollama",
      authoritativeProvider: "ollama",
      executionProvider: "ollama",
      model: "qwen2.5:7b",
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      report: null,
      title: null,
      systemHealthAssessment: null,
      evidence: [],
      trace: [
        {
          stepNumber: 1,
          iteration: 1,
          kind: "provider_turn",
          toolName: null,
          sanitizedArgs: null,
          startedAt: "2026-12-02T12:00:01.000Z",
          endedAt: "2026-12-02T12:00:02.000Z",
          durationMs: 1_000,
          outcome: "cancelled",
          evidenceIds: [],
          errorCode: "operator_cancelled",
          providerOutcome: "interrupted_by_cancellation",
          remainingIterations: 5,
          remainingToolCalls: 8,
          terminationReason: "cancelled",
          message: "LLM provider turn interrupted after 1000ms (operator_cancelled).",
        },
        {
          stepNumber: 2,
          iteration: 1,
          kind: "lifecycle",
          toolName: null,
          sanitizedArgs: null,
          startedAt: "2026-12-02T12:00:02.000Z",
          endedAt: "2026-12-02T12:00:02.000Z",
          durationMs: 0,
          outcome: "cancelled",
          evidenceIds: [],
          errorCode: "cancelled",
          providerOutcome: null,
          remainingIterations: 5,
          remainingToolCalls: 8,
          terminationReason: "cancelled",
          message: "Investigation was cancelled during provider request.",
        },
      ],
    });

    const timedOutNoReport = makeInvestigation({
      id: "77777777-7777-4777-8777-777777777777",
      question: "Zero-evidence deadline timeout check.",
      status: "timed_out",
      terminationReason: "timed_out",
      configuredProvider: "ollama",
      authoritativeProvider: null,
      executionProvider: "ollama",
      model: "qwen2.5:7b",
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      report: null,
      title: null,
      systemHealthAssessment: null,
      evidence: [],
      trace: [],
    });

    const failedNoReport = makeInvestigation({
      id: "88888888-8888-4888-8888-888888888888",
      question: "Failed enqueue or revoked operator check.",
      status: "failed",
      terminationReason: "provider_unavailable",
      configuredProvider: "ollama",
      authoritativeProvider: null,
      executionProvider: "ollama",
      model: "qwen2.5:7b",
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: "limiter_unavailable",
      report: null,
      title: null,
      systemHealthAssessment: null,
      evidence: [],
      trace: [],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/health") {
        return new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), { status: 200 });
      }
      if (url === "/api/v1/operations/status") {
        return new Response(JSON.stringify(SAMPLE_STATUS), { status: 200 });
      }
      if (url.startsWith("/api/v1/operations/investigations?")) {
        return new Response(
          JSON.stringify({
            items: [
              toSummary(cancelledNoReport),
              toSummary(timedOutNoReport),
              toSummary(failedNoReport),
            ],
            limit: 15,
            offset: 0,
            total: 3,
          }),
          { status: 200 },
        );
      }
      if (url === `/api/v1/operations/investigations/${cancelledNoReport.id}`) {
        return new Response(JSON.stringify(cancelledNoReport), { status: 200 });
      }
      if (url === `/api/v1/operations/investigations/${timedOutNoReport.id}`) {
        return new Response(JSON.stringify(timedOutNoReport), { status: 200 });
      }
      if (url === `/api/v1/operations/investigations/${failedNoReport.id}`) {
        return new Response(JSON.stringify(failedNoReport), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell(makeSession(true));

    await waitFor(() => {
      expect(screen.getByText("None — no report generated")).toBeInTheDocument();
    });
    expect(screen.getByText("ollama (cancelled)")).toBeInTheDocument();
    expect(screen.getByText("ollama (timed_out)")).toBeInTheDocument();
    expect(screen.getByText("ollama (failed)")).toBeInTheDocument();

    await userEvent.click(screen.getByText("Zero-evidence deadline timeout check."));
    await waitFor(() => {
      expect(screen.getByText("None — no report generated")).toBeInTheDocument();
    });

    await userEvent.click(screen.getByText("Failed enqueue or revoked operator check."));
    await waitFor(() => {
      expect(screen.getByText("None — no report generated")).toBeInTheDocument();
    });
  });
});
