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

export type PaymentProviderId = "stripe_test" | "local_simulator" | "local_crypto";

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
): "sandbox" | "stripe_test" | "local_simulator" | "local_crypto" {
  if (!provider) return "sandbox";
  if (provider.id === "stripe_test") return "stripe_test";
  if (provider.id === "local_crypto") return "local_crypto";
  return "local_simulator";
}

export function isProviderSessionId(providerId: PaymentProviderId, sessionId: string): boolean {
  if (providerId === "stripe_test") return sessionId.startsWith("cs_test_");
  if (providerId === "local_crypto") return sessionId.startsWith("cs_crypto_");
  return sessionId.startsWith("cs_sim_");
}

export function paymentMethodForProvider(
  providerId: PaymentProviderId | undefined,
): "card" | "crypto" | "unselected" {
  if (!providerId) return "unselected";
  if (providerId === "local_crypto") return "crypto";
  return "card";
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
