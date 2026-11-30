import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ThemeProvider, useTheme } from "./providers/theme-provider";

function ThemeTestControl() {
  const { theme, setTheme } = useTheme();
  return <button onClick={() => setTheme("dark")}>Current theme: {theme}</button>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  document.documentElement.className = "";
});

function renderApp(route = "/") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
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

describe("application shell", () => {
  it("shows a loading state while the health request is pending", () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));

    renderApp();

    expect(screen.getByText("API Connecting")).toBeInTheDocument();
  });

  it("renders the dashboard and successful backend connection", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    renderApp();

    expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: /revenue over the last seven days/i }),
    ).toBeInTheDocument();
    expect(screen.getByText("Total revenue")).toBeInTheDocument();
    expect(screen.getByText("Total payments")).toBeInTheDocument();
    expect(screen.getByText("Payment success rate")).toBeInTheDocument();
    expect(screen.getByText("$19,443.80")).toBeInTheDocument();
    expect(await screen.findByText("API Connected")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/v1/health");
  });

  it("marks the current navigation item and changes routes", async () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));
    renderApp("/transactions");

    expect(screen.getByRole("heading", { name: "Transactions" })).toBeInTheDocument();
    const activeLinks = screen.getAllByRole("link", { name: "Transactions" });
    expect(activeLinks[0]).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getAllByRole("link", { name: "Customers" })[0]!);
    expect(await screen.findByRole("heading", { name: "Customers" })).toBeInTheDocument();
  });

  it("opens the accessible mobile navigation sheet", async () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));
    renderApp();

    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(await screen.findByRole("dialog", { name: "Navigation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close navigation" })).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("link", { name: "Customers" }).at(-1)!);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Navigation" })).not.toBeInTheDocument(),
    );
    expect(await screen.findByRole("heading", { name: "Customers" })).toBeInTheDocument();
  });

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

  it("switches theme from the application menu", async () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));
    renderApp();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Theme: System" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Dark" }));

    await waitFor(() => {
      expect(window.localStorage.getItem("flowledger-theme")).toBe("dark");
      expect(document.documentElement).toHaveClass("dark");
    });
  });

  it("shows an unavailable health state for an invalid response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));

    renderApp();

    expect(await screen.findByText("API Unavailable")).toBeInTheDocument();
  });

  it("shows an unavailable health state for a malformed response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "degraded", version: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    renderApp();

    expect(await screen.findByText("API Unavailable")).toBeInTheDocument();
  });

  it.each([
    ["/payment-links", "Payment links"],
    ["/customers", "Customers"],
    ["/crypto", "Crypto"],
    ["/ai-insights", "AI insights"],
    ["/settings", "Settings"],
  ])("renders the %s route", (route, heading) => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));
    renderApp(route);
    expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument();
  });

  it("renders the not-found route", () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));
    renderApp("/missing");

    expect(screen.getByRole("heading", { name: "Page not found" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Return to overview" })).toHaveAttribute("href", "/");
  });
});
