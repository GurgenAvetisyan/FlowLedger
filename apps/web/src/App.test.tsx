import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderApp() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
}

describe("welcome page", () => {
  it("shows a loading state while the health request is pending", () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => undefined));

    renderApp();

    expect(screen.getByText("API Connecting…")).toBeInTheDocument();
  });

  it("shows a successful backend connection", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "ok", version: "0.1.0" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    renderApp();

    expect(
      screen.getByRole("heading", { name: /financial operations, brought into focus/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText("API Connected")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/v1/health");
  });

  it("shows an unavailable state when the API responds with an error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));

    renderApp();

    expect(await screen.findByText("API Unavailable")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shows an unavailable state for a malformed health response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "degraded", version: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    renderApp();

    expect(await screen.findByText("API Unavailable")).toBeInTheDocument();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  });
});
