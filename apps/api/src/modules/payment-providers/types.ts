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
  /**
   * Set when authoritative provider inspection detects an anomaly that requires
   * operator investigation (for example, post-confirmation block reorganization)
   * without automatically reversing a settled payment.
   */
  investigationRequired?: boolean;
  diagnosticCode?: string | null;
}

export interface VerifiedProviderEvent {
  id: string;
  type: string;
  livemode: boolean;
  accountId: string | null;
  objectId: string | null;
}

export const KNOWN_PAYMENT_PROVIDER_IDS = [
  "stripe_test",
  "local_simulator",
  "local_crypto",
] as const;

export type PaymentProviderId = (typeof KNOWN_PAYMENT_PROVIDER_IDS)[number];

export function isKnownPaymentProviderId(value: string): value is PaymentProviderId {
  return (KNOWN_PAYMENT_PROVIDER_IDS as readonly string[]).includes(value);
}

export interface ProviderCapabilities {
  readonly supportsCheckoutCreation: boolean;
  readonly supportsReconciliation: boolean;
  readonly supportsWebhooks: boolean;
  readonly supportsFeeSync: boolean;
  readonly supportsLateSettlementAfterCheckoutExpiry: boolean;
}

export interface ProviderAvailability {
  readonly providerId: PaymentProviderId;
  readonly configured: boolean;
  readonly availableForCheckout: boolean;
  readonly availableForReconciliation: boolean;
  readonly capabilities: ProviderCapabilities;
  readonly unavailableReason: string | null;
  readonly accountScope: string | null;
}

export type ProviderErrorCode =
  | "provider_unconfigured"
  | "unknown_provider"
  | "invalid_session_id"
  | "session_not_found"
  | "chain_instance_mismatch"
  | "token_mismatch"
  | "chain_id_mismatch"
  | "deployment_identity_mismatch"
  | "correlation_mismatch"
  | "post_confirmation_reorg"
  | "idempotency_window_expired"
  | "request_fingerprint_mismatch"
  | "provider_rejected"
  | "provider_unavailable"
  | "rpc_unavailable"
  | "network_timeout"
  | "rate_limited"
  | "ambiguous_outcome";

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
  readonly code: ProviderErrorCode;

  constructor(
    message = "Payment provider rejected checkout creation",
    code: ProviderErrorCode = "provider_rejected",
  ) {
    super(message);
    this.name = "DefiniteProviderError";
    this.code = code;
  }
}

export class AmbiguousProviderError extends Error {
  readonly code: ProviderErrorCode;

  constructor(
    message = "Payment provider outcome is uncertain",
    code: ProviderErrorCode = "ambiguous_outcome",
  ) {
    super(message);
    this.name = "AmbiguousProviderError";
    this.code = code;
  }
}

export class ProviderUnavailableError extends Error {
  readonly providerId: string;
  readonly code: Extract<
    ProviderErrorCode,
    "provider_unconfigured" | "unknown_provider" | "provider_unavailable"
  >;

  constructor(
    providerId: string,
    code: Extract<
      ProviderErrorCode,
      "provider_unconfigured" | "unknown_provider" | "provider_unavailable"
    >,
    message?: string,
  ) {
    super(message ?? `Payment provider ${providerId} is unavailable (${code})`);
    this.name = "ProviderUnavailableError";
    this.providerId = providerId;
    this.code = code;
  }
}

export interface ClassifiedProviderError {
  readonly kind: "permanent" | "transient" | "unconfigured";
  readonly code: ProviderErrorCode;
}

export function classifyProviderError(error: unknown): ClassifiedProviderError {
  if (error instanceof ProviderUnavailableError) {
    if (error.code === "provider_unconfigured" || error.code === "unknown_provider") {
      return { kind: "unconfigured", code: error.code };
    }
    return { kind: "transient", code: error.code };
  }
  if (error instanceof DefiniteProviderError) {
    return { kind: "permanent", code: error.code };
  }
  if (error instanceof AmbiguousProviderError) {
    return { kind: "transient", code: error.code };
  }
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    if (message.includes("timed out") || message.includes("timeout")) {
      return { kind: "transient", code: "network_timeout" };
    }
    if (message.includes("rate limit") || message.includes("429")) {
      return { kind: "transient", code: "rate_limited" };
    }
    if (message.includes("incompatible chain instance")) {
      return { kind: "permanent", code: "chain_instance_mismatch" };
    }
    if (message.includes("token does not match")) {
      return { kind: "permanent", code: "token_mismatch" };
    }
    if (message.includes("chain id does not match")) {
      return { kind: "permanent", code: "chain_id_mismatch" };
    }
    if (message.includes("deployment identity")) {
      return { kind: "permanent", code: "deployment_identity_mismatch" };
    }
    if (message.includes("not found") && message.includes("checkout session")) {
      return { kind: "permanent", code: "session_not_found" };
    }
  }
  return { kind: "transient", code: "provider_unavailable" };
}
