import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CurrencyDisplay, PaymentStatusBadge } from "./shared";
import { ErrorState, LoadingState, EmptyState } from "./ui/states";
import { dashboardMetrics, recentTransactions, revenueByDay } from "@/lib/dashboard-data";

describe("reusable presentation components", () => {
  it("formats integer minor units as currency", () => {
    render(<CurrencyDisplay amountMinor={12345} />);
    expect(screen.getByText("$123.45")).toBeInTheDocument();
  });

  it("renders payment status text", () => {
    render(<PaymentStatusBadge status="refunded" />);
    expect(screen.getByText("Refunded")).toBeInTheDocument();
  });

  it("provides observable loading, empty, and retry states", () => {
    const retry = vi.fn();
    const { rerender } = render(<LoadingState />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading content");

    rerender(<EmptyState title="No records" />);
    expect(screen.getByRole("heading", { name: "No records" })).toBeInTheDocument();

    rerender(<ErrorState onRetry={retry} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });
});

describe("dashboard mock data", () => {
  it("is deterministic and uses integer minor units", () => {
    expect(revenueByDay).toHaveLength(7);
    expect(revenueByDay.every(({ amountMinor }) => Number.isInteger(amountMinor))).toBe(true);
    expect(recentTransactions.every(({ amountMinor }) => Number.isInteger(amountMinor))).toBe(true);
    expect(dashboardMetrics[0]?.amountMinor).toBe(1_944_380);
  });
});
