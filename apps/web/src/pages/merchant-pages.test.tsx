import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as FramerMotion from "framer-motion";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { ThemeProvider } from "@/providers/theme-provider";
import { preloadRoutes } from "@/test/preload-routes";

vi.mock("framer-motion", async (importOriginal) => {
  const actual = await importOriginal<typeof FramerMotion>();
  return {
    ...actual,
    AnimatePresence: ({ children }: { children: ReactNode }) => children,
  };
});

const MERCHANT_ID = "22222222-2222-4222-8222-222222222222";
const PAYMENT_ID_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PAYMENT_ID_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function makeSession(role: "owner" | "admin" | "viewer" = "owner") {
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
          id: MERCHANT_ID,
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
    platformOperator: false,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderRoute(route: string) {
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
  window.localStorage.clear();
  document.documentElement.className = "";
});

describe("CryptoPage", () => {
  it("renders metrics, network disclosure, blockchain vs seeded records, and payment detail navigation", async () => {
    const user = userEvent.setup();
    const txHash = `0x${"a".repeat(64)}`;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(makeSession()));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url.includes(`/api/v1/merchants/${MERCHANT_ID}/crypto/overview`)) {
        return Promise.resolve(
          json({
            merchantId: MERCHANT_ID,
            currency: "USD",
            network: {
              sandbox: true,
              networkName: "FlowLedger Local Anvil",
              chainId: "31337",
              tokenSymbol: "mUSDC",
              tokenName: "FlowLedger Test USD",
              tokenDecimals: 6,
              configured: true,
              activeCheckoutProvider: false,
              requiredConfirmations: 3,
              demoFundingEnabled: false,
              activeChainInstanceId: "flchain_test1234",
              tokenAddress: `0x${"1".repeat(40)}`,
              disclosure:
                "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.",
            },
            summary: {
              confirmedVolumeMinor: "12500",
              confirmedTokenAtomic: "125000000",
              confirmedTokenDisplay: "125.00",
              confirmedCount: 1,
              pendingCount: 0,
              processingCount: 1,
              pendingVolumeMinor: "4500",
              investigationCount: 1,
              blockchainBackedCount: 1,
              seededSandboxCount: 1,
              totalCount: 2,
            },
            items: [
              {
                id: PAYMENT_ID_1,
                merchantId: MERCHANT_ID,
                reference: "pay_crypto_confirmed1",
                amountMinor: "12500",
                currency: "USD",
                status: "succeeded",
                provider: "local_crypto",
                isBlockchainBacked: true,
                customerName: "Ada Lovelace",
                customerEmail: "ada@example.com",
                createdAt: "2026-12-02T12:00:00.000Z",
                updatedAt: "2026-12-02T12:05:00.000Z",
                succeededAt: "2026-12-02T12:05:00.000Z",
                providerSessionStatus: "reconciliation_required",
                investigationRequired: true,
                crypto: {
                  networkName: "FlowLedger Local Anvil",
                  chainId: "31337",
                  chainInstanceId: "flchain_test1234",
                  tokenSymbol: "mUSDC",
                  tokenAddress: `0x${"1".repeat(40)}`,
                  receivingAddress: `0x${"2".repeat(40)}`,
                  amountTokenAtomic: "125000000",
                  amountTokenDisplay: "125.00",
                  txHash,
                  confirmationsObserved: 4,
                  requiredConfirmations: 3,
                  confirmationState: "confirmed",
                  observedAt: "2026-12-02T12:01:00.000Z",
                  confirmedAt: "2026-12-02T12:05:00.000Z",
                  diagnosticCode: null,
                  evidenceCount: 1,
                },
              },
              {
                id: PAYMENT_ID_2,
                merchantId: MERCHANT_ID,
                reference: "pay_seed_crypto0001",
                amountMinor: "4500",
                currency: "USD",
                status: "processing",
                provider: "sandbox",
                isBlockchainBacked: false,
                customerName: "Seeded Payer",
                customerEmail: null,
                createdAt: "2026-12-01T10:00:00.000Z",
                updatedAt: "2026-12-01T10:00:00.000Z",
                succeededAt: null,
                providerSessionStatus: null,
                investigationRequired: false,
                crypto: null,
              },
            ],
            total: 2,
            page: 1,
            pageSize: 20,
            totalPages: 1,
          }),
        );
      }
      if (url === `/api/v1/merchants/${MERCHANT_ID}/payments/${PAYMENT_ID_1}`) {
        return Promise.resolve(
          json({
            id: PAYMENT_ID_1,
            merchantId: MERCHANT_ID,
            reference: "pay_crypto_confirmed1",
            amountMinor: "12500",
            feeMinor: "0",
            feeStatus: "not_applicable",
            netAmountMinor: "12500",
            currency: "USD",
            status: "succeeded",
            paymentMethod: "crypto",
            provider: "local_crypto",
            customerName: "Ada Lovelace",
            customerEmail: "ada@example.com",
            createdAt: "2026-12-02T12:00:00.000Z",
            updatedAt: "2026-12-02T12:05:00.000Z",
            succeededAt: "2026-12-02T12:05:00.000Z",
            events: [
              {
                id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                paymentId: PAYMENT_ID_1,
                previousStatus: null,
                newStatus: "succeeded",
                eventType: "created",
                createdAt: "2026-12-02T12:00:00.000Z",
              },
            ],
            crypto: {
              networkName: "FlowLedger Local Anvil",
              chainId: "31337",
              chainInstanceId: "flchain_test1234",
              tokenSymbol: "mUSDC",
              tokenAddress: `0x${"1".repeat(40)}`,
              receivingAddress: `0x${"2".repeat(40)}`,
              amountTokenAtomic: "125000000",
              amountTokenDisplay: "125.00",
              txHash,
              confirmationsObserved: 4,
              requiredConfirmations: 3,
              confirmationState: "confirmed",
              observedAt: "2026-12-02T12:01:00.000Z",
              confirmedAt: "2026-12-02T12:05:00.000Z",
              diagnosticCode: null,
            },
          }),
        );
      }
      if (url === `/api/v1/merchants/${MERCHANT_ID}/payments/${PAYMENT_ID_1}/events`) {
        return Promise.resolve(json([]));
      }
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderRoute("/crypto");
    expect(await screen.findByRole("heading", { name: "Crypto" })).toBeInTheDocument();
    expect(
      await screen.findByText(/FlowLedger Test USD \(mUSDC\) is a fictional/),
    ).toBeInTheDocument();
    expect(screen.getAllByText("$125.00").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Investigation required/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/No chain transaction \(seeded\)/i).length).toBeGreaterThan(0);

    // Click row to open PaymentDetailDialog
    await user.click(screen.getAllByRole("button", { name: "Ada Lovelace" })[0]!);
    const dialog = await screen.findByRole("dialog", { name: "Payment details" });
    expect(within(dialog).getByText("pay_crypto_confirmed1")).toBeInTheDocument();
    expect(within(dialog).getByText(txHash)).toBeInTheDocument();
  });

  it("shows error state with retry when crypto overview fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(makeSession()));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      return Promise.resolve(json({ error: "Unavailable" }, 503));
    });
    renderRoute("/crypto");
    expect(await screen.findByText("Crypto overview could not be loaded.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});

describe("CustomersPage", () => {
  it("renders grouped customers, anonymous count, customer detail dialog, and payment detail navigation", async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(makeSession()));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url.includes(`/api/v1/merchants/${MERCHANT_ID}/customers/detail`)) {
        return Promise.resolve(
          json({
            merchantId: MERCHANT_ID,
            customer: {
              email: "grace@example.com",
              name: "Grace Hopper",
              confirmedVolumeMinor: "25000",
              currency: "USD",
              confirmedPaymentCount: 2,
              totalPaymentCount: 3,
              lastPaymentAt: "2026-12-03T09:00:00.000Z",
              firstPaymentAt: "2026-12-01T09:00:00.000Z",
            },
            payments: {
              items: [
                {
                  id: PAYMENT_ID_1,
                  merchantId: MERCHANT_ID,
                  reference: "pay_customer_hist1",
                  amountMinor: "15000",
                  feeMinor: "300",
                  feeStatus: "known",
                  netAmountMinor: "14700",
                  currency: "USD",
                  status: "succeeded",
                  paymentMethod: "card",
                  provider: "local_simulator",
                  customerName: "Grace Hopper",
                  customerEmail: "grace@example.com",
                  createdAt: "2026-12-03T09:00:00.000Z",
                  updatedAt: "2026-12-03T09:00:00.000Z",
                  succeededAt: "2026-12-03T09:00:00.000Z",
                },
              ],
              total: 1,
              page: 1,
              pageSize: 10,
              totalPages: 1,
            },
          }),
        );
      }
      if (url.includes(`/api/v1/merchants/${MERCHANT_ID}/customers`)) {
        return Promise.resolve(
          json({
            merchantId: MERCHANT_ID,
            currency: "USD",
            items: [
              {
                email: "grace@example.com",
                name: "Grace Hopper",
                confirmedVolumeMinor: "25000",
                currency: "USD",
                confirmedPaymentCount: 2,
                totalPaymentCount: 3,
                lastPaymentAt: "2026-12-03T09:00:00.000Z",
                firstPaymentAt: "2026-12-01T09:00:00.000Z",
              },
            ],
            total: 1,
            page: 1,
            pageSize: 20,
            totalPages: 1,
            anonymousPaymentCount: 4,
          }),
        );
      }
      if (url === `/api/v1/merchants/${MERCHANT_ID}/payments/${PAYMENT_ID_1}`) {
        return Promise.resolve(
          json({
            id: PAYMENT_ID_1,
            merchantId: MERCHANT_ID,
            reference: "pay_customer_hist1",
            amountMinor: "15000",
            feeMinor: "300",
            feeStatus: "known",
            netAmountMinor: "14700",
            currency: "USD",
            status: "succeeded",
            paymentMethod: "card",
            provider: "local_simulator",
            customerName: "Grace Hopper",
            customerEmail: "grace@example.com",
            createdAt: "2026-12-03T09:00:00.000Z",
            updatedAt: "2026-12-03T09:00:00.000Z",
            succeededAt: "2026-12-03T09:00:00.000Z",
            events: [],
            crypto: null,
          }),
        );
      }
      if (url === `/api/v1/merchants/${MERCHANT_ID}/payments/${PAYMENT_ID_1}/events`) {
        return Promise.resolve(json([]));
      }
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderRoute("/customers");
    expect(await screen.findByRole("heading", { name: "Customers" })).toBeInTheDocument();
    expect(await screen.findByText(/4 anonymous payments without email/i)).toBeInTheDocument();

    // Open customer detail dialog
    await user.click(screen.getAllByRole("button", { name: /Grace Hopper/i })[0]!);
    const customerDialog = await screen.findByRole("dialog", { name: "Grace Hopper" });
    expect(within(customerDialog).getByText("pay_customer_hist1")).toBeInTheDocument();

    // Navigate from customer history to payment detail dialog
    await user.click(within(customerDialog).getByRole("button", { name: "pay_customer_hist1" }));
    expect(await screen.findByRole("dialog", { name: "Payment details" })).toBeInTheDocument();
  });
});

describe("SettingsPage", () => {
  function settingsPayload(role: "owner" | "viewer") {
    return {
      merchant: {
        id: MERCHANT_ID,
        name: "Northwind",
        slug: "northwind",
        defaultCurrency: "USD",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      currentRole: role,
      canEditMerchantProfile: role === "owner",
      platformOperator: false,
      memberVisibility: role === "owner" ? "full" : "minimized",
      teamMembers: [
        {
          userId: "11111111-1111-4111-8111-111111111111",
          displayName: "Alex Doe",
          email: "alex@example.com",
          role,
          joinedAt: "2026-01-01T00:00:00.000Z",
          isCurrentUser: true,
        },
        {
          userId: "99999999-9999-4999-8999-999999999999",
          displayName: role === "owner" ? "Sam Smith" : "Sam S.",
          email: role === "owner" ? "sam@example.com" : null,
          role: "admin",
          joinedAt: "2026-01-02T00:00:00.000Z",
          isCurrentUser: false,
        },
      ],
      paymentConfiguration: {
        sandboxMode: true,
        activeCheckoutProvider: "local_simulator",
        providers: [
          {
            providerId: "local_simulator",
            label: "Local payment simulator",
            configured: true,
            availableForCheckout: true,
            availableForReconciliation: true,
            supportsWebhooks: true,
            supportsFeeSync: true,
          },
        ],
        crypto: {
          networkName: "FlowLedger Local Anvil",
          chainId: "31337",
          tokenSymbol: "mUSDC",
          tokenName: "FlowLedger Test USD",
          tokenDecimals: 6,
          configured: false,
          requiredConfirmations: 3,
          demoFundingEnabled: false,
          disclosure: "Fictional local token.",
        },
      },
    };
  }

  it("enforces viewer read-only merchant profile and minimized peer visibility", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(makeSession("viewer")));
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url === `/api/v1/merchants/${MERCHANT_ID}/settings`) {
        return Promise.resolve(json(settingsPayload("viewer")));
      }
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderRoute("/settings");
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByLabelText("Merchant name")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save merchant profile" })).not.toBeInTheDocument();
    expect(screen.getByText("Hidden for viewer role")).toBeInTheDocument();
    expect(screen.getByText("Sam S.")).toBeInTheDocument();
  });

  it("supports appearance switching, profile updates, and password change redirecting to login", async () => {
    const user = userEvent.setup();
    let authenticated = true;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") {
        return Promise.resolve(
          authenticated
            ? json(makeSession("owner"))
            : json({ error: "Authentication required" }, 401),
        );
      }
      if (url === "/api/v1/health")
        return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
      if (url === "/api/v1/auth/csrf") return Promise.resolve(json({ csrfToken: "c".repeat(32) }));
      if (url === `/api/v1/merchants/${MERCHANT_ID}/settings`) {
        return Promise.resolve(json(settingsPayload("owner")));
      }
      if (url === "/api/v1/auth/profile" && init?.method === "PATCH") {
        return Promise.resolve(
          json({
            user: {
              ...makeSession("owner").user,
              firstName: "Alexis",
              lastName: "Updated",
            },
          }),
        );
      }
      if (url === "/api/v1/auth/change-password" && init?.method === "POST") {
        authenticated = false;
        return Promise.resolve(
          json({
            status: "password_changed",
            reauthenticationRequired: true,
          }),
        );
      }
      return Promise.resolve(json({ error: "Unexpected" }, 500));
    });

    renderRoute("/settings");
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();

    // Appearance preference switching
    fireEvent.click(screen.getByRole("radio", { name: /Dark/i }));
    await waitFor(() => {
      expect(window.localStorage.getItem("flowledger-theme")).toBe("dark");
      expect(document.documentElement).toHaveClass("dark");
    });

    // User profile update
    const firstNameInput = screen.getByLabelText("First name");
    await user.clear(firstNameInput);
    await user.type(firstNameInput, "Alexis");
    await user.click(screen.getByRole("button", { name: "Save user profile" }));
    expect(await screen.findByText("User profile saved.")).toBeInTheDocument();

    // Password change redirects to /login?reason=password_changed
    await user.type(screen.getByLabelText("Current password"), "CurrentPassword123!");
    await user.type(screen.getByLabelText("New password"), "BrandNewPassword123!");
    await user.type(screen.getByLabelText("Confirm new password"), "BrandNewPassword123!");
    await user.click(screen.getByRole("button", { name: "Update password" }));
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
    expect(
      screen.getByText(/Your password was updated and existing sessions were revoked/i),
    ).toBeInTheDocument();
  });
});
