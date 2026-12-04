import {
  authResponseSchema,
  changePasswordResponseSchema,
  csrfResponseSchema,
  cryptoOverviewResponseSchema,
  customerDetailResponseSchema,
  customerListResponseSchema,
  dashboardMetricsSchema,
  checkoutInitiationResponseSchema,
  checkoutPublicStatusSchema,
  errorResponseSchema,
  membershipSchema,
  merchantSettingsResponseSchema,
  paymentLinkListResponseSchema,
  paymentLinkSummarySchema,
  publicPaymentLinkSchema,
  paymentDetailsSchema,
  paymentEventSchema,
  paymentListResponseSchema,
  insightsAskResponseSchema,
  insightsOverviewResponseSchema,
  insightsRefreshResponseSchema,
  insightsStatusResponseSchema,
  investigationDetailSchema,
  investigationListResponseSchema,
  operationsStatusResponseSchema,
  updateUserProfileResponseSchema,
  type AuthResponse,
  type ChangePasswordRequest,
  type CreateInvestigationRequest,
  type CryptoOverviewQuery,
  type CustomerDetailQuery,
  type CustomerListQuery,
  type DashboardQuery,
  type CreatePaymentLink,
  type InsightsAskRequest,
  type InsightsPeriodQuery,
  type InsightsRefreshRequest,
  type InvestigationListQuery,
  type LoginRequest,
  type PaymentListQuery,
  type PaymentLinkListQuery,
  type RegisterRequest,
  type UpdateMerchantProfileRequest,
  type UpdateUserProfileRequest,
} from "@flowledger/shared";
import { z } from "zod";
import type { ZodType } from "zod";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function parseError(response: Response): Promise<ApiError> {
  try {
    const body: unknown = await response.json();
    const parsed = errorResponseSchema.safeParse(body);
    return new ApiError(response.status, parsed.success ? parsed.data.error : "Request failed");
  } catch {
    return new ApiError(response.status, "Request failed");
  }
}

async function request<T>(path: string, schema: ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: "include" });
  if (!response.ok) throw await parseError(response);
  const body: unknown = await response.json();
  return schema.parse(body);
}

async function csrfToken(): Promise<string> {
  const response = await request("/api/v1/auth/csrf", csrfResponseSchema);
  return response.csrfToken;
}

async function authMutation(
  path: string,
  body?: LoginRequest | RegisterRequest,
): Promise<AuthResponse | undefined> {
  const token = await csrfToken();
  const response = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "x-csrf-token": token,
    },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) throw await parseError(response);
  if (response.status === 204) return undefined;
  const payload: unknown = await response.json();
  return authResponseSchema.parse(payload);
}

export const authApi = {
  session: () => request("/api/v1/auth/me", authResponseSchema),
  login: (input: LoginRequest) => authMutation("/api/v1/auth/login", input),
  register: (input: RegisterRequest) => authMutation("/api/v1/auth/register", input),
  logout: () => authMutation("/api/v1/auth/logout"),
  updateProfile: (input: UpdateUserProfileRequest) =>
    authenticatedJsonMutation(
      "/api/v1/auth/profile",
      updateUserProfileResponseSchema,
      input,
      undefined,
      "PATCH",
    ),
  changePassword: (input: ChangePasswordRequest) =>
    authenticatedJsonMutation("/api/v1/auth/change-password", changePasswordResponseSchema, input),
};

function queryString(
  values: Record<string, string | number | boolean | string[] | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === "") continue;
    search.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const result = search.toString();
  return result ? `?${result}` : "";
}

export const paymentQueryKeys = {
  all: ["merchant-payments"] as const,
  dashboard: (merchantId: string, query: DashboardQuery) =>
    [...paymentQueryKeys.all, merchantId, "dashboard", query] as const,
  list: (merchantId: string, query: PaymentListQuery) =>
    [...paymentQueryKeys.all, merchantId, "list", query] as const,
  detail: (merchantId: string, paymentId: string) =>
    [...paymentQueryKeys.all, merchantId, "detail", paymentId] as const,
  events: (merchantId: string, paymentId: string) =>
    [...paymentQueryKeys.all, merchantId, "events", paymentId] as const,
};

export const paymentsApi = {
  dashboard: (merchantId: string, query: DashboardQuery) =>
    request(
      `/api/v1/merchants/${merchantId}/dashboard${queryString({ ...query })}`,
      dashboardMetricsSchema,
    ),
  list: (merchantId: string, query: PaymentListQuery) =>
    request(
      `/api/v1/merchants/${merchantId}/payments${queryString({ ...query })}`,
      paymentListResponseSchema,
    ),
  detail: (merchantId: string, paymentId: string) =>
    request(`/api/v1/merchants/${merchantId}/payments/${paymentId}`, paymentDetailsSchema),
  events: (merchantId: string, paymentId: string) =>
    request(
      `/api/v1/merchants/${merchantId}/payments/${paymentId}/events`,
      z.array(paymentEventSchema),
    ),
};

async function authenticatedJsonMutation<T>(
  path: string,
  schema: ZodType<T>,
  body: unknown,
  signal?: AbortSignal,
  method: "POST" | "PATCH" = "POST",
): Promise<T> {
  const token = await csrfToken();
  return request(path, schema, {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-csrf-token": token,
    },
    body: JSON.stringify(body),
    signal,
  });
}

export const paymentLinkQueryKeys = {
  all: ["payment-links"] as const,
  list: (merchantId: string, query: PaymentLinkListQuery) =>
    [...paymentLinkQueryKeys.all, merchantId, "list", query] as const,
  public: (token: string) => [...paymentLinkQueryKeys.all, "public", token] as const,
  checkout: (token: string) => [...paymentLinkQueryKeys.all, "checkout", token] as const,
};

export const paymentLinksApi = {
  list: (merchantId: string, query: PaymentLinkListQuery) =>
    request(
      `/api/v1/merchants/${merchantId}/payment-links${queryString({ ...query })}`,
      paymentLinkListResponseSchema,
    ),
  create: (merchantId: string, input: CreatePaymentLink) =>
    authenticatedJsonMutation(
      `/api/v1/merchants/${merchantId}/payment-links`,
      paymentLinkSummarySchema,
      input,
    ),
  deactivate: (merchantId: string, linkId: string) =>
    authenticatedJsonMutation(
      `/api/v1/merchants/${merchantId}/payment-links/${linkId}/deactivate`,
      paymentLinkSummarySchema,
      {},
    ),
  publicLink: (token: string) =>
    request(`/api/v1/public/payment-links/${token}`, publicPaymentLinkSchema),
  checkout: (token: string, input: { customerEmail?: string | null }, idempotencyKey: string) =>
    request(`/api/v1/public/payment-links/${token}/checkout`, checkoutInitiationResponseSchema, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(input),
    }),
  status: (token: string, signal?: AbortSignal) =>
    request(`/api/v1/public/checkout/${token}/status`, checkoutPublicStatusSchema, { signal }),
};

const simulatorSessionSchema = z
  .object({
    providerSessionId: z.string().regex(/^cs_sim_[A-Za-z0-9_-]+$/),
    checkoutToken: z.string().min(16).max(128),
    checkoutState: z.enum(["open", "complete", "expired"]),
    paymentState: z.enum(["unpaid", "paid", "no_payment_required"]),
    amountMinor: z.string().regex(/^[0-9]+$/),
    currency: z.literal("USD"),
    expiresAt: z.string().datetime({ offset: true }),
    feeStatus: z.enum(["pending", "known"]),
    feeMinor: z.string().regex(/^[0-9]+$/),
    simulated: z.literal(true),
    scenarios: z.array(z.string()),
  })
  .strict();

const simulatorScenarioResultSchema = z
  .object({
    applied: z.string(),
    eventCount: z.number().int().nonnegative(),
    checkoutState: z.enum(["open", "complete", "expired"]),
    paymentState: z.enum(["unpaid", "paid", "no_payment_required"]),
    feeStatus: z.enum(["pending", "known"]),
    feeMinor: z.string().regex(/^[0-9]+$/),
    simulated: z.literal(true),
  })
  .strict();

export const simulatorApi = {
  session: (providerSessionId: string) =>
    request(`/api/v1/simulator/sessions/${providerSessionId}`, simulatorSessionSchema),
  applyScenario: (providerSessionId: string, scenario: string) =>
    request(
      `/api/v1/simulator/sessions/${providerSessionId}/scenarios`,
      simulatorScenarioResultSchema,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario }),
      },
    ),
};

const cryptoCheckoutSessionSchema = z
  .object({
    providerSessionId: z.string().regex(/^cs_crypto_[A-Za-z0-9_-]+$/),
    checkoutToken: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
    merchantName: z.string().min(1).max(120),
    title: z.string().min(1).max(120),
    description: z.string().max(500).nullable(),
    amountUsdMinor: z.string().regex(/^[0-9]+$/),
    amountTokenAtomic: z.string().regex(/^[0-9]+$/),
    amountTokenDisplay: z.string().min(1),
    currency: z.literal("USD"),
    tokenSymbol: z.literal("mUSDC"),
    tokenName: z.string().min(1),
    tokenDecimals: z.literal(6),
    tokenAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    receivingAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    networkName: z.string().min(1),
    chainId: z.string().regex(/^[0-9]+$/),
    chainInstanceId: z.string().min(1),
    requiredConfirmations: z.number().int().positive(),
    confirmationsObserved: z.number().int().nonnegative(),
    confirmationState: z
      .enum([
        "observed",
        "confirming",
        "confirmed",
        "orphaned",
        "mismatched",
        "investigation_required",
      ])
      .nullable(),
    txHash: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/)
      .nullable(),
    fundingSubmitted: z.boolean().optional(),
    paymentStatus: z.enum(["pending", "processing", "succeeded", "failed", "expired"]),
    expiresAt: z.string().datetime({ offset: true }),
    demoFundingEnabled: z.boolean(),
    disclosure: z.string().min(1),
  })
  .strict();

const cryptoSubmitResultSchema = z
  .object({
    outcome: z.enum(["submitted", "already_submitted"]),
    txHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/),
    state: z.enum(["broadcast", "mined", "ambiguous"]),
  })
  .strict();

export const cryptoCheckoutQueryKeys = {
  session: (sessionId: string) => ["crypto-checkout", sessionId] as const,
};

export const cryptoCheckoutApi = {
  session: (sessionId: string) =>
    request(`/api/v1/public/crypto/checkout/${sessionId}`, cryptoCheckoutSessionSchema),
  sendTestTokens: (sessionId: string, input: { checkoutToken: string; idempotencyKey: string }) =>
    request(
      `/api/v1/public/crypto/checkout/${sessionId}/send-test-tokens`,
      cryptoSubmitResultSchema,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": input.idempotencyKey,
        },
        body: JSON.stringify({ checkoutToken: input.checkoutToken }),
      },
    ),
  refresh: (sessionId: string) =>
    request(`/api/v1/public/crypto/checkout/${sessionId}/refresh`, checkoutPublicStatusSchema, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
};

export const insightsQueryKeys = {
  all: ["merchant", "insights"] as const,
  overview: (merchantId: string, query: InsightsPeriodQuery) =>
    [...insightsQueryKeys.all, merchantId, "overview", query] as const,
  status: (merchantId: string) => [...insightsQueryKeys.all, merchantId, "status"] as const,
};

export const insightsApi = {
  overview: (merchantId: string, query: InsightsPeriodQuery, signal?: AbortSignal) =>
    request(
      `/api/v1/merchants/${merchantId}/insights${queryString({ ...query })}`,
      insightsOverviewResponseSchema,
      { signal },
    ),
  status: (merchantId: string, signal?: AbortSignal) =>
    request(`/api/v1/merchants/${merchantId}/insights/status`, insightsStatusResponseSchema, {
      signal,
    }),
  refresh: (merchantId: string, input: InsightsRefreshRequest) =>
    authenticatedJsonMutation(
      `/api/v1/merchants/${merchantId}/insights/refresh`,
      insightsRefreshResponseSchema,
      input,
    ),
  ask: (merchantId: string, input: InsightsAskRequest, signal?: AbortSignal) =>
    authenticatedJsonMutation(
      `/api/v1/merchants/${merchantId}/insights/ask`,
      insightsAskResponseSchema,
      input,
      signal,
    ),
};

export const operationsQueryKeys = {
  all: ["operations"] as const,
  status: () => [...operationsQueryKeys.all, "status"] as const,
  list: (query: Partial<InvestigationListQuery>) =>
    [...operationsQueryKeys.all, "list", query] as const,
  detail: (id: string) => [...operationsQueryKeys.all, "detail", id] as const,
};

export const operationsApi = {
  status: (signal?: AbortSignal) =>
    request("/api/v1/operations/status", operationsStatusResponseSchema, { signal }),
  list: (query: Partial<InvestigationListQuery> = {}, signal?: AbortSignal) =>
    request(
      `/api/v1/operations/investigations${queryString({ ...query })}`,
      investigationListResponseSchema,
      { signal },
    ),
  detail: (id: string, signal?: AbortSignal) =>
    request(`/api/v1/operations/investigations/${id}`, investigationDetailSchema, { signal }),
  create: (input: CreateInvestigationRequest, signal?: AbortSignal) =>
    authenticatedJsonMutation(
      "/api/v1/operations/investigations",
      investigationDetailSchema,
      input,
      signal,
    ),
  cancel: (id: string, signal?: AbortSignal) =>
    authenticatedJsonMutation(
      `/api/v1/operations/investigations/${id}/cancel`,
      investigationDetailSchema,
      {},
      signal,
    ),
};

export const cryptoOverviewQueryKeys = {
  all: ["merchant", "crypto"] as const,
  overview: (merchantId: string, query: Partial<CryptoOverviewQuery>) =>
    [...cryptoOverviewQueryKeys.all, merchantId, "overview", query] as const,
};

export const cryptoOverviewApi = {
  overview: (merchantId: string, query: Partial<CryptoOverviewQuery>) =>
    request(
      `/api/v1/merchants/${merchantId}/crypto/overview${queryString({ ...query })}`,
      cryptoOverviewResponseSchema,
    ),
};

export const customersQueryKeys = {
  all: ["merchant", "customers"] as const,
  list: (merchantId: string, query: Partial<CustomerListQuery>) =>
    [...customersQueryKeys.all, merchantId, "list", query] as const,
  detail: (merchantId: string, query: Partial<CustomerDetailQuery>) =>
    [...customersQueryKeys.all, merchantId, "detail", query] as const,
};

export const customersApi = {
  list: (merchantId: string, query: Partial<CustomerListQuery>) =>
    request(
      `/api/v1/merchants/${merchantId}/customers${queryString({ ...query })}`,
      customerListResponseSchema,
    ),
  detail: (merchantId: string, query: CustomerDetailQuery) =>
    request(
      `/api/v1/merchants/${merchantId}/customers/detail${queryString({ ...query })}`,
      customerDetailResponseSchema,
    ),
};

export const settingsQueryKeys = {
  all: ["merchant", "settings"] as const,
  detail: (merchantId: string) => [...settingsQueryKeys.all, merchantId] as const,
};

export const settingsApi = {
  get: (merchantId: string) =>
    request(`/api/v1/merchants/${merchantId}/settings`, merchantSettingsResponseSchema),
  updateMerchantProfile: (merchantId: string, input: UpdateMerchantProfileRequest) =>
    authenticatedJsonMutation(
      `/api/v1/merchants/${merchantId}`,
      membershipSchema,
      input,
      undefined,
      "PATCH",
    ),
};
