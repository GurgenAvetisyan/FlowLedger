import type { PaymentStatus } from "@flowledger/shared";

const allowedTransitions: Readonly<Record<PaymentStatus, ReadonlySet<PaymentStatus>>> = {
  pending: new Set(["processing", "succeeded", "failed", "expired"]),
  processing: new Set(["succeeded", "failed", "expired"]),
  succeeded: new Set(),
  failed: new Set(),
  expired: new Set(),
};

export function canTransitionPayment(from: PaymentStatus, to: PaymentStatus): boolean {
  return allowedTransitions[from].has(to);
}

export class InvalidPaymentTransitionError extends Error {
  constructor(
    public readonly from: PaymentStatus,
    public readonly to: PaymentStatus,
  ) {
    super(`Invalid payment transition from ${from} to ${to}`);
    this.name = "InvalidPaymentTransitionError";
  }
}
