import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ThemeProvider } from "./providers/theme-provider";
import { preloadRoutes } from "./test/preload-routes";

const merchantId = "22222222-2222-4222-8222-222222222222";
const secondMerchantId = "33333333-3333-4333-8333-333333333333";
const paymentId = "44444444-4444-4444-8444-444444444444";
const session = {
  user: {
    id: "11111111-1111-4111-8111-111111111111",
    email: "alex@example.com",
    firstName: "Alex",
    lastName: "Doe",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  memberships: [merchantId, secondMerchantId].map((id, index) => ({
    merchant: {
      id,
      name: index === 0 ? "Northwind" : "Contoso",
      slug: index === 0 ? "northwind" : "contoso",
      defaultCurrency: "USD",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    role: "owner",
    createdAt: "2026-01-01T00:00:00.000Z",
  })),
};
const payment = {
  id: paymentId,
  merchantId,
  reference: "pay_demo_00000001",
  amountMinor: "12345",
  feeMinor: "345",
  netAmountMinor: "12000",
  currency: "USD",
  status: "succeeded",
  paymentMethod: "card",
  provider: "sandbox",
  customerName: "Fictional Customer",
  customerEmail: "fictional@example.com",
  createdAt: "2026-01-02T12:00:00.000Z",
  updatedAt: "2026-01-02T12:01:00.000Z",
  succeededAt: "2026-01-02T12:01:00.000Z",
};
const event = {
  id: "55555555-5555-4555-8555-555555555555",
  paymentId,
  previousStatus: null,
  newStatus: "succeeded",
  eventType: "created",
  createdAt: payment.createdAt,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function dashboard(id = merchantId) {
  const amount = id === merchantId ? "12345" : "999";
  return {
    merchantId: id,
    currency: "USD",
    interval: {
      start: "2026-01-01T00:00:00.000Z",
      end: "2026-01-08T00:00:00.000Z",
    },
    grossRevenueMinor: amount,
    netRevenueMinor: amount,
    totalFeesMinor: "0",
    totalPayments: 1,
    successfulPayments: 1,
    failedPayments: 0,
    pendingPayments: 0,
    successRate: 100,
    previousPeriod: {
      grossRevenueMinor: "0",
      netRevenueMinor: "0",
      totalPayments: 0,
      grossRevenueChangePercent: null,
      totalPaymentsChangePercent: null,
    },
    revenueByDay: [
      { date: "2026-01-01", grossRevenueMinor: "0" },
      { date: "2026-01-02", grossRevenueMinor: amount },
    ],
    paymentMethodDistribution: [
      { paymentMethod: "card", paymentCount: 1, grossRevenueMinor: amount },
    ],
    recentPayments: [{ ...payment, merchantId: id, amountMinor: amount, netAmountMinor: amount }],
  };
}

function renderApp(route = "/") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <ThemeProvider>
          <App />
        </ThemeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function mockApi(options: { dashboardError?: boolean; dashboardUnauthorized?: boolean } = {}) {
  let sessionRequests = 0;
  return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url === "/api/v1/auth/me") {
      sessionRequests += 1;
      return Promise.resolve(
        options.dashboardUnauthorized && sessionRequests > 1
          ? json({ error: "Authentication required" }, 401)
          : json(session),
      );
    }
    if (url === "/api/v1/health") return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
    if (url.includes("/dashboard")) {
      if (options.dashboardUnauthorized) {
        return Promise.resolve(json({ error: "Authentication required" }, 401));
      }
      if (options.dashboardError) return Promise.resolve(json({ error: "Unavailable" }, 503));
      return Promise.resolve(
        json(dashboard(url.includes(secondMerchantId) ? secondMerchantId : merchantId)),
      );
    }
    if (url.endsWith(`/${paymentId}/events`)) return Promise.resolve(json([event]));
    if (url.endsWith(`/${paymentId}`))
      return Promise.resolve(json({ ...payment, events: [event] }));
    if (url.includes("/payments")) {
      return Promise.resolve(
        json({ items: [payment], total: 1, page: 1, pageSize: 25, totalPages: 1 }),
      );
    }
    return Promise.resolve(json({ error: "Unexpected request" }, 500));
  });
}

beforeAll(preloadRoutes);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("merchant payment interface", () => {
  it("loads dashboard metrics, accessible revenue data, and date-range changes", async () => {
    const fetchMock = mockApi();
    renderApp();
    expect((await screen.findAllByText("$123.45")).length).toBeGreaterThan(0);
    expect(screen.getByRole("img", { name: "Daily gross revenue" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Dashboard date range" }), {
      target: { value: "30d" },
    });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("preset=30d"),
        expect.objectContaining({ credentials: "include" }),
      ),
    );
  });

  it("shows a recoverable dashboard error and retries", async () => {
    const fetchMock = mockApi({ dashboardError: true });
    renderApp();
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be loaded");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).includes("/dashboard")),
      ).toHaveLength(2),
    );
  });

  it("returns to sign-in when a payment request observes an expired session", async () => {
    mockApi({ dashboardUnauthorized: true });
    renderApp();
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
  });

  it("does not display stale analytics after merchant switching", async () => {
    mockApi();
    renderApp();
    expect((await screen.findAllByText("$123.45")).length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole("combobox", { name: "Active merchant" }), {
      target: { value: secondMerchantId },
    });
    expect((await screen.findAllByText("$9.99")).length).toBeGreaterThan(0);
    expect(screen.queryByText("$123.45")).not.toBeInTheDocument();
  });

  it("filters transactions and renders payment details with status history", async () => {
    const fetchMock = mockApi();
    renderApp("/transactions");
    expect(await screen.findByText("1 transactions")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Status" }), {
      target: { value: "succeeded" },
    });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("status=succeeded"),
        expect.objectContaining({ credentials: "include" }),
      ),
    );
    const transactionButtons = await screen.findAllByRole("button", {
      name: /Fictional Customer/,
    });
    const tableButton = transactionButtons.find((button) => button.closest("table"));
    if (!tableButton) throw new Error("Expected a transaction table action");
    fireEvent.click(tableButton);
    expect(await screen.findByRole("dialog", { name: "Payment details" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Status history" })).toBeInTheDocument();
    expect(screen.getAllByText("Succeeded").length).toBeGreaterThan(0);
  });

  it("provides compact transaction cards without hiding amount or status", async () => {
    mockApi();
    renderApp("/transactions");
    const transactionButtons = await screen.findAllByRole("button", {
      name: /Fictional Customer/,
    });
    const card = transactionButtons.find((button) => !button.closest("table"));
    if (!card) throw new Error("Expected a compact transaction card");
    expect(card).toHaveTextContent("$123.45");
    expect(card).toHaveTextContent("Succeeded");
  });
});
