export type ProviderOperationState =
  | "creating"
  | "created"
  | "failed"
  | "indeterminate"
  | "reconciliation_required"
  | "expired";

export interface ProviderCheckoutRequest {
  checkoutSessionId: string;
  checkoutToken: string;
  paymentId: string;
  merchantId: string;
  title: string;
  amountMinor: bigint;
  currency: "USD";
  customerEmail: string | null;
  expiresAt: Date;
}

export interface ProviderCheckoutSession {
  sessionId: string;
  paymentIntentId: string | null;
  url: string;
  expiresAt: Date;
  state: "open" | "complete" | "expired";
  paymentState: "unpaid" | "paid" | "no_payment_required";
  confirmedAt: Date | null;
  amountMinor: bigint;
  currency: "USD";
  checkoutSessionId: string | null;
  paymentId: string | null;
  merchantId: string | null;
  fee: { status: "pending" } | { status: "known"; amountMinor: bigint; currency: "USD" };
}

export interface VerifiedProviderEvent {
  id: string;
  type: string;
  livemode: boolean;
  accountId: string | null;
  objectId: string | null;
}

export type PaymentProviderId = "stripe_test" | "local_simulator";

export interface CheckoutProvider {
  readonly id: PaymentProviderId;
  createCheckout(
    request: ProviderCheckoutRequest,
    idempotencyKey: string,
  ): Promise<ProviderCheckoutSession>;
  retrieveCheckout(sessionId: string): Promise<ProviderCheckoutSession>;
  verifyWebhook(payload: Buffer, signature: string): VerifiedProviderEvent;
}

export function checkoutModeFor(
  provider: CheckoutProvider | undefined,
): "sandbox" | "stripe_test" | "local_simulator" {
  if (!provider) return "sandbox";
  return provider.id === "stripe_test" ? "stripe_test" : "local_simulator";
}

export function isProviderSessionId(providerId: PaymentProviderId, sessionId: string): boolean {
  if (providerId === "stripe_test") return sessionId.startsWith("cs_test_");
  return sessionId.startsWith("cs_sim_");
}

export class DefiniteProviderError extends Error {
  constructor(message = "Payment provider rejected checkout creation") {
    super(message);
    this.name = "DefiniteProviderError";
  }
}

export class AmbiguousProviderError extends Error {
  constructor(message = "Payment provider outcome is uncertain") {
    super(message);
    this.name = "AmbiguousProviderError";
  }
}
