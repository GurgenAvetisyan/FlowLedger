import type {
  CheckoutInitiationResponse,
  CheckoutPublicStatus,
  CreatePaymentLink,
  PaymentLinkDetails,
  PaymentLinkListQuery,
  PaymentLinkListResponse,
  PaymentLinkSummary,
  PublicPaymentLink,
} from "@flowledger/shared";

export type PaymentLinkAccess = "authorized" | "not_found" | "suspended" | "forbidden";

export type PaymentLinkResult<T> =
  | { access: "authorized"; value: T }
  | { access: "not_found" }
  | { access: "suspended" }
  | { access: "forbidden" };

export interface CheckoutRequest {
  idempotencyKey: string;
  requestFingerprint: string;
  customerEmail: string | null;
}

export type CheckoutResult =
  | { outcome: "created" | "existing"; value: CheckoutInitiationResponse }
  | { outcome: "conflict" }
  | { outcome: "not_found" }
  | { outcome: "unavailable" };

export interface PaymentLinkRepository {
  list(
    userId: string,
    merchantId: string,
    query: PaymentLinkListQuery,
    now?: Date,
  ): Promise<PaymentLinkResult<PaymentLinkListResponse>>;
  create(
    userId: string,
    merchantId: string,
    input: CreatePaymentLink,
    now?: Date,
  ): Promise<PaymentLinkResult<PaymentLinkSummary>>;
  detail(
    userId: string,
    merchantId: string,
    linkId: string,
    now?: Date,
  ): Promise<PaymentLinkResult<PaymentLinkDetails | undefined>>;
  deactivate(
    userId: string,
    merchantId: string,
    linkId: string,
    now?: Date,
  ): Promise<PaymentLinkResult<PaymentLinkSummary | undefined>>;
  publicLink(token: string, now?: Date): Promise<PublicPaymentLink | undefined>;
  initiateCheckout(token: string, request: CheckoutRequest, now?: Date): Promise<CheckoutResult>;
  publicStatus(token: string, now?: Date): Promise<CheckoutPublicStatus | undefined>;
  findCheckoutSessionIdByToken?(token: string): Promise<string | undefined>;
}
