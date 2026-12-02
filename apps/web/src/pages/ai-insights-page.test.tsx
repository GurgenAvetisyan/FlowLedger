import type {
  InsightsAskResponse,
  InsightsOverviewResponse,
  InsightsStatusResponse,
} from "@flowledger/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as FramerMotion from "framer-motion";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { ThemeProvider } from "../providers/theme-provider";
import { preloadRoutes } from "../test/preload-routes";

vi.mock("framer-motion", async (importOriginal) => {
  const actual = await importOriginal<typeof FramerMotion>();
  return {
    ...actual,
    AnimatePresence: ({ children }: { children: ReactNode }) => children,
  };
});

const MERCHANT_A = "22222222-2222-4222-8222-222222222222";
const MERCHANT_B = "33333333-3333-4333-8333-333333333333";

function buildSession(role: "owner" | "viewer" = "owner", includeSecondMerchant = false) {
  return {
    user: {
      id: "11111111-1111-4111-8111-111111111111",
      email: "alex@example.com",
      firstName: "Alex",
      lastName: "Doe",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    memberships: [
      {
        merchant: {
          id: MERCHANT_A,
          name: "Northwind",
          slug: "northwind",
          defaultCurrency: "USD",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        role,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      ...(includeSecondMerchant
        ? [
            {
              merchant: {
                id: MERCHANT_B,
                name: "Contoso",
                slug: "contoso",
                defaultCurrency: "USD",
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              role: "owner" as const,
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ]
        : []),
    ],
  };
}

function makeOverview(options?: {
  merchantId?: string;
  empty?: boolean;
  isLlm?: boolean;
  fallbackUsed?: boolean;
}): InsightsOverviewResponse {
  const merchantId = options?.merchantId ?? MERCHANT_A;
  const empty = options?.empty ?? false;
  const isLlm = options?.isLlm ?? false;
  const fallbackUsed = options?.fallbackUsed ?? false;
  return {
    context: {
      contextSchemaVersion: "1.0",
      promptTemplateVersion: "2026-12-02.v3",
      merchantId,
      currency: "USD",
      sourceDataAt: "2026-12-02T10:00:00.000Z",
      contextFingerprint: "a".repeat(64),
      analysis: {
        currency: "USD",
        interval: {
          start: "2026-11-02T00:00:00.000Z",
          end: "2026-12-03T00:00:00.000Z",
          previousStart: "2026-10-02T00:00:00.000Z",
          previousEnd: "2026-11-02T00:00:00.000Z",
          durationDays: 30,
          partialCurrentDayIncluded: true,
        },
        isEmptyDataset: empty,
        grossRevenueMinor: empty ? "0" : "25000",
        knownFeesMinor: empty ? "0" : "750",
        netRevenueMinor: empty ? "0" : "24250",
        netRevenueComplete: true,
        pendingFeePayments: 0,
        totalPayments: empty ? 0 : 5,
        successfulPayments: empty ? 0 : 4,
        failedPayments: empty ? 0 : 1,
        pendingPayments: 0,
        outstandingPendingVolumeMinor: "0",
        successRate: empty ? null : 80,
        failureRate: empty ? null : 20,
        averageSuccessfulValueMinor: empty ? null : "6250",
        previousPeriod: {
          grossRevenueMinor: empty ? "0" : "10000",
          knownFeesMinor: empty ? "0" : "300",
          netRevenueMinor: empty ? "0" : "9700",
          netRevenueComplete: true,
          pendingFeePayments: 0,
          totalPayments: empty ? 0 : 3,
          successfulPayments: empty ? 0 : 3,
          failedPayments: 0,
          pendingPayments: 0,
          successRate: empty ? null : 100,
        },
        changes: {
          grossRevenueDeltaMinor: empty ? "0" : "15000",
          grossRevenueChangePercent: empty ? null : 150,
          totalPaymentsDelta: empty ? 0 : 2,
          totalPaymentsChangePercent: empty ? null : 66.67,
          successRateChangePp: empty ? null : -20,
        },
        investigationRequiredCryptoCount: empty ? 0 : 1,
        providerBreakdown: empty
          ? []
          : [
              {
                provider: "local_simulator",
                totalPayments: 4,
                successfulPayments: 4,
                failedPayments: 0,
                pendingPayments: 0,
                grossRevenueMinor: "25000",
                knownFeesMinor: "750",
                pendingFeePayments: 0,
                successRate: 100,
                failureRate: 0,
                averageSuccessfulValueMinor: "6250",
              },
              {
                provider: "local_crypto",
                totalPayments: 1,
                successfulPayments: 0,
                failedPayments: 1,
                pendingPayments: 0,
                grossRevenueMinor: "0",
                knownFeesMinor: "0",
                pendingFeePayments: 0,
                successRate: 0,
                failureRate: 100,
                averageSuccessfulValueMinor: null,
              },
            ],
      },
      anomalies: [
        {
          metric: "daily_gross_revenue",
          status: empty ? "insufficient_history" : "normal",
          evaluatedDate: empty ? null : "2026-12-01",
          observedValue: empty ? null : "5000",
          baselineMedian: empty ? null : "4000",
          baselineMad: empty ? null : "500",
          baselineObservationCount: empty ? 0 : 14,
          modifiedZScore: empty ? null : 1.35,
          threshold: 3.5,
          method: "rolling_median_mad",
          lookbackDays: 28,
          explanation: empty
            ? "Fewer than 7 prior UTC days exist."
            : "2026-12-01 is within normal range.",
        },
      ],
      insights: empty
        ? []
        : [
            {
              id: "insight.crypto_investigation_required",
              type: "crypto_investigation_required",
              severity: "warning",
              title: "1 crypto payments require investigation",
              explanation: "1 local crypto transfer record is flagged investigation_required.",
              detectionRule: "Deterministic rule: confirmation_state = investigation_required.",
              suggestedAction: "Inspect flagged local crypto transaction.",
              recommendationId: "inspect_crypto_investigations",
              factIds: ["reconciliation.investigation_count"],
              uncertaintyNote: null,
            },
          ],
      facts: [
        {
          id: "revenue.current",
          metricType: "gross_revenue",
          value: empty ? "0" : "25000",
          displayValue: empty ? "$0.00" : "$250.00",
          unit: "usd_minor",
          currency: "USD",
          period: {
            start: "2026-11-02T00:00:00.000Z",
            end: "2026-12-03T00:00:00.000Z",
            previousStart: "2026-10-02T00:00:00.000Z",
            previousEnd: "2026-11-02T00:00:00.000Z",
          },
          comparisonValue: empty ? "0" : "10000",
          changeValue: empty ? "0" : "15000",
          availability: "available",
          methodology: "Sum of succeeded USD minor units.",
          provider: null,
          sourceTimestamp: "2026-12-02T10:00:00.000Z",
        },
        {
          id: "reconciliation.investigation_count",
          metricType: "crypto_investigation_required_count",
          value: empty ? "0" : "1",
          displayValue: empty
            ? "0 crypto payments requiring investigation"
            : "1 crypto payments requiring investigation",
          unit: "count",
          currency: null,
          period: {
            start: "2026-11-02T00:00:00.000Z",
            end: "2026-12-03T00:00:00.000Z",
            previousStart: "2026-10-02T00:00:00.000Z",
            previousEnd: "2026-11-02T00:00:00.000Z",
          },
          comparisonValue: null,
          changeValue: null,
          availability: "available",
          methodology: "Count of crypto_transfer_evidence flagged investigation_required.",
          provider: "local_crypto",
          sourceTimestamp: "2026-12-02T10:00:00.000Z",
        },
      ],
    },
    narrative: {
      status: empty ? "insufficient_data" : "answered",
      providerMode: isLlm || fallbackUsed ? "ollama" : "rules",
      authoritativeProvider: isLlm ? "ollama" : "rules",
      isLlmGenerated: isLlm,
      fallbackUsed,
      fallbackReason: fallbackUsed ? "ollama_unavailable" : null,
      model: isLlm || fallbackUsed ? "qwen2.5:1.5b" : null,
      category: empty ? "insufficient_data" : "revenue_overview",
      claimIds: empty ? ["dataset_empty"] : ["revenue_recorded"],
      summary: empty
        ? "No sandbox payment records exist in the selected UTC period."
        : "Gross revenue totaled $250.00 across 5 payments.",
      modelNote: isLlm ? "Optional model note referencing $250.00." : null,
      sections: [],
      evidenceFactIds: ["revenue.current"],
      recommendationIds: [empty ? "collect_more_history" : "inspect_crypto_investigations"],
      suggestedActions: [
        empty ? "Allow activity to accumulate." : "Inspect flagged crypto transaction.",
      ],
      dataLimitations: [],
      disclaimer: isLlm
        ? "Analytical aid generated from recorded merchant metrics only."
        : "Deterministic rules-based analysis (not LLM-generated).",
      generatedAt: "2026-12-02T10:00:00.000Z",
      contextFingerprint: "a".repeat(64),
      contextSchemaVersion: "1.0",
      promptTemplateVersion: "2026-12-02.v3",
      usage: null,
    },
    freshness: {
      sourceDataAt: "2026-12-02T10:00:00.000Z",
      generatedAt: "2026-12-02T10:00:00.000Z",
      expiresAt: "2026-12-02T10:05:00.000Z",
      cacheHit: false,
      stale: false,
    },
  };
}

function makeStatus(providerAvailable = true): InsightsStatusResponse {
  return {
    merchantId: MERCHANT_A,
    configuredProvider: "rules",
    model: null,
    providerAvailable,
    providerReason: providerAvailable ? null : "provider_unreachable",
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
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderInsights(route = "/ai-insights") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[route]}>
          <ThemeProvider>
            <App />
          </ThemeProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

beforeAll(preloadRoutes);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("Financial Insights page and Assistant UI", () => {
  it("renders authoritative metrics, detected insights, provider table, and non-LLM rules badge", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(buildSession()));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url.includes("/insights/status")) return Promise.resolve(json(makeStatus()));
      if (url.includes("/insights?")) return Promise.resolve(json(makeOverview()));
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderInsights();
    expect(await screen.findByRole("heading", { name: "Financial insights" })).toBeInTheDocument();
    expect((await screen.findAllByText("$250.00")).length).toBeGreaterThan(0);
    expect(screen.getByText("Rules-based analysis (not LLM)")).toBeInTheDocument();
    expect(screen.getByText("1 crypto payments require investigation")).toBeInTheDocument();
    expect(screen.getAllByText("local_simulator").length).toBeGreaterThan(0);
  });

  it("handles period switching, custom UTC range validation, and empty datasets", async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(buildSession()));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url.includes("/insights/status")) return Promise.resolve(json(makeStatus()));
      if (url.includes("preset=7d")) return Promise.resolve(json(makeOverview({ empty: true })));
      if (url.includes("/insights?")) return Promise.resolve(json(makeOverview()));
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderInsights();
    const select = await screen.findByRole("combobox", { name: "Analysis period" });
    fireEvent.change(select, { target: { value: "7d" } });
    expect(await screen.findByText("No payment activity in this period")).toBeInTheDocument();

    fireEvent.change(select, { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("Custom start date"), {
      target: { value: "2026-11-15" },
    });
    fireEvent.change(screen.getByLabelText("Custom end date"), {
      target: { value: "2026-11-10" },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "End date must be after start date.",
    );
    expect(requestedUrls.some((u) => u.includes("preset=7d"))).toBe(true);
  });

  it("displays fallback and LLM provider badges accurately and handles assistant Q&A + merchant switch cleanup", async () => {
    const user = userEvent.setup();
    const overview = makeOverview({ fallbackUsed: true });
    const askResponse: InsightsAskResponse = {
      merchantId: MERCHANT_A,
      currency: "USD",
      interval: overview.context.analysis.interval,
      facts: overview.context.facts,
      anomalies: overview.context.anomalies,
      insights: overview.context.insights,
      narrative: {
        ...overview.narrative,
        isLlmGenerated: true,
        fallbackUsed: false,
        fallbackReason: null,
        authoritativeProvider: "ollama",
        summary: "Observed gross revenue was $250.00. <script>alert(1)</script>",
        modelNote: "Supplemental context referencing $250.00.",
      },
      freshness: overview.freshness,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(buildSession("owner", true)));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url === "/api/v1/auth/csrf") return Promise.resolve(json({ csrfToken: "c".repeat(32) }));
      if (url.includes("/insights/status")) return Promise.resolve(json(makeStatus(false)));
      if (url.includes("/insights/ask")) return Promise.resolve(json(askResponse));
      if (url.includes(`/merchants/${MERCHANT_B}/insights?`)) {
        return Promise.resolve(json(makeOverview({ merchantId: MERCHANT_B, empty: true })));
      }
      if (url.includes("/insights?")) return Promise.resolve(json(overview));
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderInsights();
    expect(await screen.findByText("Rules fallback (ollama unavailable)")).toBeInTheDocument();

    const textarea = screen.getByLabelText("Ask a financial question");
    await user.type(textarea, "How much revenue did my business generate?");
    await user.click(screen.getByRole("button", { name: "Ask assistant" }));

    expect(
      await screen.findByText("Observed gross revenue was $250.00. <script>alert(1)</script>"),
    ).toBeInTheDocument();
    expect(screen.getByText("Validated conclusions")).toBeInTheDocument();
    expect(screen.getByText(/Model interpretation note \(non-authoritative\)/)).toBeInTheDocument();
    expect(screen.getByText(/Supplemental context referencing \$250\.00\./)).toBeInTheDocument();
    // Script literal rendered purely as escaped text, never as an executable DOM script node
    expect(document.querySelectorAll("script")).toHaveLength(0);

    // Switch merchant -> session-only assistant turns clear immediately
    const merchantSwitcher = screen.getByRole("combobox", { name: "Active merchant" });
    fireEvent.change(merchantSwitcher, { target: { value: MERCHANT_B } });
    await waitFor(() => {
      expect(
        screen.queryByText("Observed gross revenue was $250.00. <script>alert(1)</script>"),
      ).not.toBeInTheDocument();
    });
  });

  it("shows recoverable rate-limit error on 429 and disables refresh for viewer role", async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(buildSession("viewer")));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url === "/api/v1/auth/csrf") return Promise.resolve(json({ csrfToken: "c".repeat(32) }));
      if (url.includes("/insights/status")) return Promise.resolve(json(makeStatus()));
      if (url.includes("/insights/ask")) {
        return Promise.resolve(json({ error: "Too many financial insights requests" }, 429));
      }
      if (url.includes("/insights?")) return Promise.resolve(json(makeOverview()));
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderInsights();
    const refreshBtn = await screen.findByRole("button", { name: "Refresh analysis" });
    expect(refreshBtn).toBeDisabled();

    await user.click(
      screen.getByRole("button", { name: "How much revenue did my business generate?" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Rate limit reached");
  });

  it("clears cached merchant insights on sign out", async () => {
    let loggedOut = false;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") {
        return Promise.resolve(
          loggedOut ? json({ error: "Authentication required" }, 401) : json(buildSession()),
        );
      }
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url === "/api/v1/auth/csrf") return Promise.resolve(json({ csrfToken: "c".repeat(32) }));
      if (url === "/api/v1/auth/logout") {
        loggedOut = true;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.includes("/insights/status")) return Promise.resolve(json(makeStatus()));
      if (url.includes("/insights?")) return Promise.resolve(json(makeOverview()));
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    const { queryClient } = renderInsights();
    expect(await screen.findByText("1 crypto payments require investigation")).toBeInTheDocument();
    expect(
      queryClient.getQueryCache().findAll({ queryKey: ["merchant", "insights"] }).length,
    ).toBeGreaterThan(0);

    fireEvent.pointerDown(screen.getByRole("button", { name: "Alex Doe account details" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));

    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
    expect(
      queryClient.getQueryCache().findAll({ queryKey: ["merchant", "insights"] }),
    ).toHaveLength(0);
  });
});
