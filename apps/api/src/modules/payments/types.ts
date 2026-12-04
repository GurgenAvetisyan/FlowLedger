import type {
  CryptoNetworkInfo,
  CryptoOverviewQuery,
  CryptoOverviewResponse,
  DashboardMetrics,
  PaymentDetails,
  PaymentEvent,
  PaymentListQuery,
  PaymentListResponse,
  PaymentStatus,
  PaymentSummary,
} from "@flowledger/shared";

export type MerchantAccess = "authorized" | "not_found" | "suspended";

export interface DateInterval {
  start: Date;
  end: Date;
}

export interface DashboardRequest {
  interval: DateInterval;
  currency: "USD";
}

export interface PaymentListRequest extends Omit<PaymentListQuery, "start" | "end"> {
  interval?: DateInterval;
}

export type PaymentResult<T> =
  | { access: "authorized"; value: T }
  | { access: "not_found" }
  | { access: "suspended" };

export interface PaymentRepository {
  dashboard(
    userId: string,
    merchantId: string,
    request: DashboardRequest,
  ): Promise<PaymentResult<DashboardMetrics>>;
  list(
    userId: string,
    merchantId: string,
    request: PaymentListRequest,
  ): Promise<PaymentResult<PaymentListResponse>>;
  detail(
    userId: string,
    merchantId: string,
    paymentId: string,
  ): Promise<PaymentResult<PaymentDetails | undefined>>;
  events(
    userId: string,
    merchantId: string,
    paymentId: string,
  ): Promise<PaymentResult<PaymentEvent[] | undefined>>;
  cryptoOverview?(
    userId: string,
    merchantId: string,
    query: CryptoOverviewQuery,
    network: CryptoNetworkInfo,
  ): Promise<PaymentResult<CryptoOverviewResponse>>;
  transition(
    merchantId: string,
    paymentId: string,
    nextStatus: PaymentStatus,
    occurredAt?: Date,
  ): Promise<PaymentSummary>;
}
