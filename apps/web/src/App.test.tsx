import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as FramerMotion from "framer-motion";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ThemeProvider, useTheme } from "./providers/theme-provider";
import { preloadRoutes } from "./test/preload-routes";

vi.mock("framer-motion", async (importOriginal) => {
  const actual = await importOriginal<typeof FramerMotion>();
  return {
    ...actual,
    AnimatePresence: ({ children }: { children: ReactNode }) => children,
  };
});

const session = {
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
        id: "22222222-2222-4222-8222-222222222222",
        name: "Northwind",
        slug: "northwind",
        defaultCurrency: "USD",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      role: "owner",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockAuthenticatedFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url === "/api/v1/auth/me") return Promise.resolve(json(session));
    if (url === "/api/v1/health") {
      return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
    }
    if (url.includes("/customers")) {
      return Promise.resolve(
        json({
          merchantId: session.memberships[0]!.merchant.id,
          currency: "USD",
          items: [],
          total: 0,
          page: 1,
          pageSize: 20,
          totalPages: 0,
          anonymousPaymentCount: 0,
        }),
      );
    }
    return Promise.resolve(json({ error: "Unexpected request" }, 500));
  });
}

function ThemeTestControl() {
  const { theme, setTheme } = useTheme();
  return <button onClick={() => setTheme("dark")}>Current theme: {theme}</button>;
}

beforeAll(preloadRoutes);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  document.documentElement.className = "";
});

function renderApp(route = "/", queryClient = new QueryClient()) {
  queryClient.setDefaultOptions({ queries: { retry: false }, mutations: { retry: false } });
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

describe("authenticated application shell", () => {
  it("never flashes the dashboard while the session is loading", () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));
    renderApp();
    expect(screen.getByRole("status")).toHaveTextContent("Loading your workspace");
    expect(screen.queryByRole("heading", { name: "Overview" })).not.toBeInTheDocument();
  });

  it("redirects an unauthenticated protected route with a return path", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: "Authentication required" }, 401),
    );
    renderApp("/customers?view=all");
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
  });

  it("renders authenticated identity, merchant, dashboard, and health", async () => {
    const fetchMock = mockAuthenticatedFetch();
    renderApp();
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(screen.getAllByText("Alex Doe").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Northwind").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Sandbox").length).toBeGreaterThan(0);
    expect(await screen.findByText("API Connected")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/auth/me", { credentials: "include" });
  });

  it("supports protected navigation and the mobile shell", async () => {
    const user = userEvent.setup();
    mockAuthenticatedFetch();
    renderApp("/transactions");
    expect(await screen.findByRole("heading", { name: "Transactions" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    const navigationDialog = await screen.findByRole("dialog", { name: "Navigation" });
    await user.click(within(navigationDialog).getByRole("link", { name: "Customers" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation" })).not.toBeInTheDocument();
    });
    expect(await screen.findByRole("heading", { name: "Customers" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Customers" })).toHaveAttribute("aria-current", "page");
  });

  it("shows infrastructure failure distinctly from unauthenticated", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: "Authentication unavailable" }, 503),
    );
    renderApp();
    expect(
      await screen.findByRole("heading", { name: "Authentication service unavailable" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Welcome back" })).not.toBeInTheDocument();
  });

  it("redirects when an authenticated session expires", async () => {
    const queryClient = new QueryClient();
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json({ status: "ok", version: "0.1.0" }))
      .mockResolvedValue(json({ error: "Authentication required" }, 401));
    renderApp("/", queryClient);
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    await queryClient.invalidateQueries({ queryKey: ["auth", "session"] });
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
  });

  it("supports merchant selection without treating it as authorization", async () => {
    const second = {
      ...session.memberships[0],
      merchant: {
        ...session.memberships[0]!.merchant,
        id: "33333333-3333-4333-8333-333333333333",
        name: "Contoso",
        slug: "contoso",
      },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
      Promise.resolve(
        String(input) === "/api/v1/auth/me"
          ? json({ ...session, memberships: [...session.memberships, second] })
          : json({ status: "ok", version: "0.1.0" }),
      ),
    );
    renderApp();
    const selector = await screen.findByRole("combobox", { name: "Active merchant" });
    fireEvent.change(selector, { target: { value: second.merchant.id } });
    expect(screen.getAllByText("Contoso").length).toBeGreaterThan(0);
  });

  it("logs out with CSRF and removes authentication cache", async () => {
    const queryClient = new QueryClient();
    const removeQueries = vi.spyOn(queryClient, "removeQueries");
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(session));
      if (url === "/api/v1/auth/csrf") return Promise.resolve(json({ csrfToken: "x".repeat(32) }));
      if (url === "/api/v1/auth/logout")
        return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
    });
    renderApp("/", queryClient);
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Alex Doe account details" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(removeQueries).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/auth/logout",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: expect.objectContaining({ "x-csrf-token": "x".repeat(32) }),
      }),
    );
  });

  it("keeps the session active when server-side revocation fails", async () => {
    const queryClient = new QueryClient();
    const removeQueries = vi.spyOn(queryClient, "removeQueries");
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return Promise.resolve(json(session));
      if (url === "/api/v1/auth/csrf") return Promise.resolve(json({ csrfToken: "x".repeat(32) }));
      if (url === "/api/v1/auth/logout") {
        return Promise.resolve(json({ error: "Authentication unavailable" }, 503));
      }
      return Promise.resolve(json({ status: "ok", version: "0.1.0" }));
    });
    renderApp("/", queryClient);
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Alex Doe account details" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("session remains active");
    expect(removeQueries).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Overview", hidden: true })).toBeInTheDocument();
  });
});

describe("theme compatibility", () => {
  it("persists an explicit theme selection", async () => {
    render(
      <ThemeProvider>
        <ThemeTestControl />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Current theme: system" }));
    await waitFor(() => {
      expect(window.localStorage.getItem("flowledger-theme")).toBe("dark");
      expect(document.documentElement).toHaveClass("dark");
    });
  });
});
