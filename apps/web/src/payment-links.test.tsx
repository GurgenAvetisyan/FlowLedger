import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { redirectToSimulatorCheckout, redirectToStripeCheckout } from "./lib/external-navigation";
import { decimalAmountToMinor } from "./pages/payment-links-page";
import { ThemeProvider } from "./providers/theme-provider";
import { preloadRoutes } from "./test/preload-routes";

vi.mock("./lib/external-navigation", () => ({
  redirectToStripeCheckout: vi.fn(),
  redirectToSimulatorCheckout: vi.fn(),
}));

const userId = "11111111-1111-4111-8111-111111111111";
const merchantId = "22222222-2222-4222-8222-222222222222";
const linkId = "33333333-3333-4333-8333-333333333333";
const publicToken = "A".repeat(32);
const checkoutToken = "B".repeat(32);
const link = {
  id: linkId,
  merchantId,
  reference: "plink_1234567890abcdef12345678",
  publicToken,
  title: "Architecture workshop",
  description: "A fictional sandbox order",
  amountMinor: "12500",
  currency: "USD",
  status: "active",
  expiresAt: null,
  createdAt: "2026-03-01T12:00:00.000Z",
  updatedAt: "2026-03-01T12:00:00.000Z",
  deactivatedAt: null,
};

function session(role: "owner" | "admin" | "viewer" = "owner") {
  return {
    user: {
      id: userId,
      email: "alex@example.com",
      firstName: "Alex",
      lastName: "Doe",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    memberships: [
      {
        merchant: {
          id: merchantId,
          name: "Northwind",
          slug: "northwind",
          defaultCurrency: "USD",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        role,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderApp(route: string) {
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

function merchantApi(role: "owner" | "admin" | "viewer" = "owner") {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    if (url === "/api/v1/auth/me") return Promise.resolve(json(session(role)));
    if (url === "/api/v1/auth/csrf") {
      return Promise.resolve(json({ csrfToken: "x".repeat(32) }));
    }
    if (url.includes("/payment-links")) {
      if (init?.method === "POST") return Promise.resolve(json(link));
      return Promise.resolve(
        json({ items: [link], total: 1, page: 1, pageSize: 20, totalPages: 1 }),
      );
    }
    return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
  });
}

beforeAll(preloadRoutes);
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("payment-link management", () => {
  it("converts decimal amounts exactly without floating point", () => {
    expect(decimalAmountToMinor("0.01")).toBe("1");
    expect(decimalAmountToMinor("125.40")).toBe("12540");
    expect(decimalAmountToMinor("1000000")).toBe("100000000");
    expect(() => decimalAmountToMinor("1.234")).toThrow("Invalid decimal amount");
  });

  it("lists responsive payment-link cards and copies the public URL", async () => {
    merchantApi();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderApp("/payment-links");

    expect(await screen.findByText("Architecture workshop")).toBeInTheDocument();
    expect(screen.getByText("$125.00")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy URL" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/pay/${publicToken}`),
    );
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("validates and creates a fixed-amount link with CSRF", async () => {
    const fetchMock = merchantApi();
    renderApp("/payment-links");
    fireEvent.click(await screen.findByRole("button", { name: "Create payment link" }));
    fireEvent.click(screen.getByRole("button", { name: "Create payment link" }));
    expect(await screen.findByText("Enter a payment title")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Payment title"), {
      target: { value: "Architecture workshop" },
    });
    fireEvent.change(screen.getByLabelText("USD amount"), { target: { value: "125.40" } });
    fireEvent.click(screen.getByRole("button", { name: "Create payment link" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/v1/merchants/${merchantId}/payment-links`,
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"amountMinor":"12540"'),
          headers: expect.objectContaining({ "x-csrf-token": "x".repeat(32) }),
        }),
      ),
    );
    expect(await screen.findByText("Payment link created")).toBeInTheDocument();
  });

  it("does not render merchant mutation controls for viewers", async () => {
    merchantApi("viewer");
    renderApp("/payment-links");
    expect(await screen.findByText("Architecture workshop")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create payment link" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deactivate" })).not.toBeInTheDocument();
  });

  it("confirms deactivation before sending the authenticated mutation", async () => {
    const fetchMock = merchantApi();
    renderApp("/payment-links");
    fireEvent.click(await screen.findByRole("button", { name: "Deactivate" }));
    expect(
      await screen.findByRole("dialog", { name: "Deactivate payment link?" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Deactivate link" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/v1/merchants/${merchantId}/payment-links/${linkId}/deactivate`,
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });
});

describe("public checkout", () => {
  it("opens without authentication and displays unavailable link states accurately", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({
        merchantName: "Northwind",
        title: link.title,
        description: link.description,
        amountMinor: link.amountMinor,
        currency: "USD",
        status: "expired",
        checkoutMode: "local_simulator",
        expiresAt: "2026-03-01T11:00:00.000Z",
      }),
    );
    renderApp(`/pay/${publicToken}`);

    expect(
      await screen.findByRole("heading", { name: "Payment link expired" }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/v1/auth/me", expect.anything());
  });

  it("preserves one idempotency key across checkout network retries", async () => {
    const checkoutRequests: RequestInit[] = [];
    let checkoutAttempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url.endsWith("/checkout")) {
        checkoutRequests.push(init ?? {});
        checkoutAttempts += 1;
        return Promise.resolve(
          checkoutAttempts === 1
            ? json({ error: "Checkout unavailable" }, 503)
            : json({
                checkoutToken,
                status: "pending",
                expiresAt: "2026-03-01T12:30:00.000Z",
                mode: "sandbox",
                providerStatus: "not_applicable",
                redirectUrl: null,
              }),
        );
      }
      if (url.includes("/api/v1/public/checkout/")) {
        return Promise.resolve(
          json({
            status: "pending",
            amountMinor: link.amountMinor,
            currency: "USD",
            paymentTitle: link.title,
            merchantName: "Northwind",
            expiresAt: "2026-03-01T12:30:00.000Z",
          }),
        );
      }
      return Promise.resolve(
        json({
          merchantName: "Northwind",
          title: link.title,
          description: link.description,
          amountMinor: link.amountMinor,
          currency: "USD",
          status: "active",
          checkoutMode: "sandbox",
          expiresAt: null,
        }),
      );
    });
    renderApp(`/pay/${publicToken}`);

    const action = await screen.findByRole("button", { name: "Create sandbox payment" });
    fireEvent.click(action);
    expect(
      await screen.findByText(/Retry uses the same protected request key/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create sandbox payment" }));
    expect(
      await screen.findByText(/awaiting authoritative provider confirmation/),
    ).toBeInTheDocument();

    expect(checkoutRequests).toHaveLength(2);
    expect(checkoutRequests[0]?.headers).toEqual(checkoutRequests[1]?.headers);
  });

  it("redirects local simulator checkout only to same-origin simulator URLs", async () => {
    const redirectUrl = "http://localhost:4173/simulator/checkout/cs_sim_exampleSession";
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/checkout")) {
        return Promise.resolve(
          json({
            checkoutToken,
            status: "pending",
            expiresAt: "2026-03-01T12:32:00.000Z",
            mode: "local_simulator",
            providerStatus: "created",
            redirectUrl,
          }),
        );
      }
      return Promise.resolve(
        json({
          merchantName: "Northwind",
          title: link.title,
          description: link.description,
          amountMinor: link.amountMinor,
          currency: "USD",
          status: "active",
          checkoutMode: "local_simulator",
          expiresAt: null,
        }),
      );
    });
    renderApp(`/pay/${publicToken}`);
    fireEvent.click(await screen.findByRole("button", { name: "Continue to simulator checkout" }));
    await waitFor(() => expect(redirectToSimulatorCheckout).toHaveBeenCalledWith(redirectUrl));
    expect(screen.getByText("Local payment simulator")).toBeInTheDocument();
  });

  it("redirects a Stripe-enabled checkout only to the validated hosted URL", async () => {
    const redirectUrl = "https://checkout.stripe.com/c/pay/cs_test_example";
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/checkout")) {
        return Promise.resolve(
          json({
            checkoutToken,
            status: "pending",
            expiresAt: "2026-03-01T12:32:00.000Z",
            mode: "stripe_test",
            providerStatus: "created",
            redirectUrl,
          }),
        );
      }
      return Promise.resolve(
        json({
          merchantName: "Northwind",
          title: link.title,
          description: link.description,
          amountMinor: link.amountMinor,
          currency: "USD",
          status: "active",
          checkoutMode: "stripe_test",
          expiresAt: null,
        }),
      );
    });
    renderApp(`/pay/${publicToken}`);
    fireEvent.click(await screen.findByRole("button", { name: "Continue to secure payment" }));
    await waitFor(() => expect(redirectToStripeCheckout).toHaveBeenCalledWith(redirectUrl));
    expect(screen.getByText("Stripe test-mode checkout")).toBeInTheDocument();
  });

  it("rejects an unexpected provider redirect and preserves a retryable error", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/checkout")) {
        return Promise.resolve(
          json({
            checkoutToken,
            status: "pending",
            expiresAt: "2026-03-01T12:32:00.000Z",
            mode: "stripe_test",
            providerStatus: "created",
            redirectUrl: "https://attacker.example/checkout",
          }),
        );
      }
      return Promise.resolve(
        json({
          merchantName: "Northwind",
          title: link.title,
          description: link.description,
          amountMinor: link.amountMinor,
          currency: "USD",
          status: "active",
          checkoutMode: "stripe_test",
          expiresAt: null,
        }),
      );
    });
    renderApp(`/pay/${publicToken}`);
    fireEvent.click(await screen.findByRole("button", { name: "Continue to secure payment" }));
    expect(await screen.findByText(/Checkout could not be created/)).toBeInTheDocument();
    expect(redirectToStripeCheckout).not.toHaveBeenCalled();
  });

  it("shows pending status after a success URL return and stops polling on terminal outcomes", async () => {
    let statusCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.includes(`/checkout/${checkoutToken}/status`)) {
        statusCalls += 1;
        return Promise.resolve(
          json({
            status: statusCalls === 1 ? "pending" : "succeeded",
            amountMinor: link.amountMinor,
            currency: "USD",
            paymentTitle: link.title,
            merchantName: "Northwind",
            expiresAt: "2026-03-01T12:32:00.000Z",
            providerStatus: "created",
          }),
        );
      }
      return Promise.resolve(json({ error: "Unexpected request" }, 500));
    });
    renderApp(`/checkout/${checkoutToken}/status`);
    expect(
      await screen.findByText(/awaiting authoritative provider confirmation/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByText(/has confirmed this payment/)).toBeInTheDocument();
    expect(
      screen.queryByText(/awaiting authoritative provider confirmation/),
    ).not.toBeInTheDocument();
  });

  it("keeps cancel returns non-terminal and surfaces reconciliation messaging", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({
        status: "pending",
        amountMinor: link.amountMinor,
        currency: "USD",
        paymentTitle: link.title,
        merchantName: "Northwind",
        expiresAt: "2026-03-01T12:32:00.000Z",
        providerStatus: "reconciliation_required",
      }),
    );
    renderApp(`/checkout/${checkoutToken}/status`);
    expect(await screen.findByText(/requires operator reconciliation/)).toBeInTheDocument();
    expect(screen.queryByText(/has confirmed this payment/)).not.toBeInTheDocument();
  });
});
