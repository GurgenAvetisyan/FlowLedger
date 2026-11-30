import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ThemeProvider } from "./providers/theme-provider";
import { preloadRoutes } from "./test/preload-routes";

const authResponse = {
  user: {
    id: "11111111-1111-4111-8111-111111111111",
    email: "ada@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  memberships: [
    {
      merchant: {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Analytical Engines",
        slug: "analytical-engines",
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
});

describe("authentication forms", () => {
  it("validates login fields and exposes accessible errors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: "Authentication required" }, 401),
    );
    renderRoute("/login");
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(await screen.findAllByRole("alert")).toHaveLength(2);
    expect(screen.getByLabelText("Email address")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "current-password");
  });

  it("renders all registration fields with password-manager metadata", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: "Authentication required" }, 401),
    );
    renderRoute("/register");
    expect(await screen.findByLabelText("First name")).toHaveAttribute(
      "autocomplete",
      "given-name",
    );
    expect(screen.getByLabelText("Last name")).toHaveAttribute("autocomplete", "family-name");
    expect(screen.getByLabelText("Email address")).toHaveAttribute("autocomplete", "email");
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "new-password");
    expect(screen.getByLabelText("Merchant name")).toHaveAttribute("autocomplete", "organization");
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findAllByRole("alert")).toHaveLength(5);
  });

  it("shows a generic login error without leaking the server response", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ error: "Authentication required" }, 401))
      .mockResolvedValueOnce(json({ csrfToken: "c".repeat(32) }))
      .mockResolvedValueOnce(json({ error: "Sensitive backend detail" }, 401));
    renderRoute("/login");
    fireEvent.change(await screen.findByLabelText("Email address"), {
      target: { value: "ada@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct-horse-battery" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(
      await screen.findByText("Unable to sign in with those credentials."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Sensitive backend detail")).not.toBeInTheDocument();
  });

  it("performs CSRF login and follows a safe internal return path", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ error: "Authentication required" }, 401))
      .mockResolvedValueOnce(json({ csrfToken: "c".repeat(32) }))
      .mockResolvedValueOnce(json(authResponse))
      .mockResolvedValue(json({ status: "ok", version: "0.1.0" }));
    renderRoute("/login?returnTo=%2Ftransactions");
    fireEvent.change(await screen.findByLabelText("Email address"), {
      target: { value: "ADA@EXAMPLE.COM" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct-horse-battery" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Transactions" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/auth/login",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "x-csrf-token": "c".repeat(32),
        }),
      }),
    );
  });

  it("registers successfully and establishes the session cache", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ error: "Authentication required" }, 401))
      .mockResolvedValueOnce(json({ csrfToken: "c".repeat(32) }))
      .mockResolvedValueOnce(json(authResponse))
      .mockResolvedValue(json({ status: "ok", version: "0.1.0" }));
    renderRoute("/register");
    const values = [
      ["First name", "Ada"],
      ["Last name", "Lovelace"],
      ["Email address", "ada@example.com"],
      ["Password", "correct-horse-battery"],
      ["Merchant name", "Analytical Engines"],
    ] as const;
    for (const [label, value] of values) {
      fireEvent.change(await screen.findByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/auth/register",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
  });

  it("rejects external and auth-loop return paths", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ error: "Authentication required" }, 401))
      .mockResolvedValueOnce(json({ csrfToken: "c".repeat(32) }))
      .mockResolvedValueOnce(json(authResponse))
      .mockResolvedValue(json({ status: "ok", version: "0.1.0" }));
    renderRoute("/login?returnTo=%2F%2Fevil.example%2Flogin");
    fireEvent.change(await screen.findByLabelText("Email address"), {
      target: { value: "ada@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct-horse-battery" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument(),
    );
  });
});
