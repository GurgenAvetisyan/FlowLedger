import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ThemeProvider } from "./providers/theme-provider";
import { preloadRoutes } from "./test/preload-routes";

const sessionId = "cs_crypto_76d2866a29b708cb3c92240471354c0b";
const checkoutToken = "y7j2mxeDpTPVXIS1YvEovtXfDW_baY8H";
const txHash = "0xa6c3b30d593a288e00ee2c21266ab9bf14a002407d96165fc9eec7e95c661a23";
const tokenAddress = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const receivingAddress = "0xAb2FeebB2C6D6094317402E1022063283aC6d502";

const merchantId = "9d12d7e8-1c0e-48b6-bf3f-34e97b6794c5";
const paymentId = "b117e987-9f10-4af7-a374-998648e118d4";

const authSession = {
  user: {
    id: "11111111-1111-4111-8111-111111111111",
    email: "ops@example.com",
    firstName: "Alex",
    lastName: "Doe",
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
  },
  memberships: [
    {
      merchant: {
        id: merchantId,
        name: "TechNova Solutions",
        slug: "technova-solutions",
        defaultCurrency: "USD",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      role: "owner",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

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

beforeAll(preloadRoutes);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("crypto checkout and payment detail UI", () => {
  it("disables duplicate demo funding after submission and wraps long hashes cleanly", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === `/api/v1/public/crypto/checkout/${sessionId}`) {
        return Promise.resolve(
          json({
            providerSessionId: sessionId,
            checkoutToken,
            merchantName: "TechNova Solutions",
            title: "Consulting Retainer",
            description: null,
            amountUsdMinor: "15000",
            amountTokenAtomic: "150000000",
            amountTokenDisplay: "150.000000",
            currency: "USD",
            tokenSymbol: "mUSDC",
            tokenName: "FlowLedger Test USD",
            tokenDecimals: 6,
            tokenAddress,
            receivingAddress,
            networkName: "Anvil Local",
            chainId: "31337",
            chainInstanceId:
              "flchain_897aad13607ce708d5950456b6cf99d33456426474e683b8f73c9800e4d8161d",
            requiredConfirmations: 3,
            confirmationsObserved: 161,
            confirmationState: "confirmed",
            txHash,
            fundingSubmitted: true,
            paymentStatus: "pending",
            expiresAt: "2026-12-03T10:41:01.295Z",
            demoFundingEnabled: true,
            disclosure:
              "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.",
          }),
        );
      }
      return Promise.resolve(json({ error: "Unexpected request" }, 500));
    });

    renderApp(`/crypto/checkout/${sessionId}`);

    expect(await screen.findByText("Consulting Retainer")).toBeInTheDocument();
    expect(screen.getByText("161/3 (threshold met)")).toBeInTheDocument();

    const hashNode = screen.getByText(txHash);
    expect(hashNode).toHaveClass("break-all", "min-w-0");

    const submitButton = screen.getByRole("button", { name: "Test tokens submitted" });
    expect(submitButton).toBeDisabled();
    expect(
      screen.getByText("A test token transfer has already been submitted for this checkout."),
    ).toBeInTheDocument();
  });

  it("triggers refresh reconciliation and renders View status once succeeded", async () => {
    let settled = false;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (
        url === `/api/v1/public/crypto/checkout/${sessionId}` &&
        (!init || init.method !== "POST")
      ) {
        return Promise.resolve(
          json({
            providerSessionId: sessionId,
            checkoutToken,
            merchantName: "TechNova Solutions",
            title: "Consulting Retainer",
            description: null,
            amountUsdMinor: "15000",
            amountTokenAtomic: "150000000",
            amountTokenDisplay: "150.000000",
            currency: "USD",
            tokenSymbol: "mUSDC",
            tokenName: "FlowLedger Test USD",
            tokenDecimals: 6,
            tokenAddress,
            receivingAddress,
            networkName: "Anvil Local",
            chainId: "31337",
            chainInstanceId:
              "flchain_897aad13607ce708d5950456b6cf99d33456426474e683b8f73c9800e4d8161d",
            requiredConfirmations: 3,
            confirmationsObserved: 161,
            confirmationState: "confirmed",
            txHash,
            fundingSubmitted: true,
            paymentStatus: settled ? "succeeded" : "pending",
            expiresAt: "2026-12-03T10:41:01.295Z",
            demoFundingEnabled: true,
            disclosure:
              "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.",
          }),
        );
      }
      if (url === `/api/v1/public/crypto/checkout/${sessionId}/refresh`) {
        settled = true;
        return Promise.resolve(
          json({
            status: "succeeded",
            amountMinor: "15000",
            currency: "USD",
            paymentTitle: "Consulting Retainer",
            merchantName: "TechNova Solutions",
            expiresAt: "2026-12-03T10:41:01.295Z",
            providerStatus: "created",
          }),
        );
      }
      return Promise.resolve(json({ error: "Unexpected request" }, 500));
    });

    renderApp(`/crypto/checkout/${sessionId}`);

    const refreshButton = await screen.findByRole("button", { name: "Refresh" });
    fireEvent.click(refreshButton);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/v1/public/crypto/checkout/${sessionId}/refresh`,
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(await screen.findByRole("link", { name: "View status" })).toBeInTheDocument();
  });

  it("renders scrollable Payment Details modal with wrapped crypto hash and clear confirmations", async () => {
    const cryptoSummary = {
      id: paymentId,
      merchantId,
      reference: "pay_checkout_59c6509774cf84920a7feed2cd90c99a",
      amountMinor: "15000",
      feeMinor: "0",
      feeStatus: "not_applicable",
      netAmountMinor: "15000",
      currency: "USD",
      status: "succeeded",
      paymentMethod: "crypto",
      provider: "local_crypto",
      customerName: null,
      customerEmail: null,
      createdAt: "2026-12-03T10:09:01.295Z",
      updatedAt: "2026-12-03T10:13:00.000Z",
      succeededAt: "2026-12-03T10:13:00.000Z",
    };

    const events = [
      {
        id: "e7a284cc-f585-409a-9f58-43042c8d2f67",
        paymentId,
        previousStatus: null,
        newStatus: "pending",
        eventType: "created",
        createdAt: "2026-12-03T10:09:01.295Z",
      },
      {
        id: "11111111-2222-4333-8444-555555555555",
        paymentId,
        previousStatus: "pending",
        newStatus: "succeeded",
        eventType: "status_changed",
        createdAt: "2026-12-03T10:13:00.000Z",
      },
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(authSession));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url.endsWith(`/${paymentId}/events`)) return Promise.resolve(json(events));
      if (url.endsWith(`/${paymentId}`)) {
        return Promise.resolve(
          json({
            ...cryptoSummary,
            events,
            crypto: {
              networkName: "Anvil Local",
              chainId: "31337",
              chainInstanceId:
                "flchain_897aad13607ce708d5950456b6cf99d33456426474e683b8f73c9800e4d8161d",
              tokenSymbol: "mUSDC",
              tokenAddress,
              receivingAddress,
              amountTokenAtomic: "150000000",
              amountTokenDisplay: "150.000000",
              txHash,
              confirmationsObserved: 161,
              requiredConfirmations: 3,
              confirmationState: "confirmed",
              observedAt: "2026-12-03T10:10:45.424Z",
              confirmedAt: "2026-12-03T10:13:00.000Z",
              diagnosticCode: null,
            },
          }),
        );
      }
      if (url.includes("/payments")) {
        return Promise.resolve(
          json({ items: [cryptoSummary], total: 1, page: 1, pageSize: 25, totalPages: 1 }),
        );
      }
      return Promise.resolve(json({ error: "Unexpected request" }, 500));
    });

    renderApp("/transactions");

    const buttons = await screen.findAllByRole("button", {
      name: /pay_checkout_59c6509774cf84920a7feed2cd90c99a/,
    });
    const tableButton = buttons.find((button) => button.closest("table"));
    if (!tableButton) throw new Error("Expected transaction table button");
    fireEvent.click(tableButton);

    const dialog = await screen.findByRole("dialog", { name: "Payment details" });
    expect(dialog).toHaveClass("max-h-[85vh]", "overflow-y-auto", "overflow-x-hidden");
    expect(await screen.findByText("161/3 (threshold met)")).toBeInTheDocument();
    const txNode = screen.getByText(txHash);
    expect(txNode).toHaveClass("break-all");
    expect(txNode.closest("div")).toHaveClass("min-w-0");
  });
});
