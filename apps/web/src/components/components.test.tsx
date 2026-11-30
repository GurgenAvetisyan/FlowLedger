import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CurrencyDisplay, PaymentStatusBadge } from "./shared";
import { ErrorState, LoadingState, EmptyState } from "./ui/states";

describe("reusable presentation components", () => {
  it("formats integer minor units as currency", () => {
    render(<CurrencyDisplay amountMinor="900719925474099301" />);
    expect(screen.getByText("$9,007,199,254,740,993.01")).toBeInTheDocument();
  });

  it("formats ordinary numeric minor units", () => {
    render(<CurrencyDisplay amountMinor={12345} />);
    expect(screen.getByText("$123.45")).toBeInTheDocument();
  });

  it("renders payment status text", () => {
    render(<PaymentStatusBadge status="processing" />);
    expect(screen.getByText("Processing")).toBeInTheDocument();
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
