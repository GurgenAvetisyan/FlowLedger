import { z } from "zod";

export const healthResponseSchema = z
  .object({
    status: z.literal("ok"),
    version: z.string().min(1),
  })
  .strict();

const readyResponseSchema = z
  .object({
    status: z.literal("ready"),
    checks: z
      .object({
        postgres: z.literal("up"),
        redis: z.literal("up"),
      })
      .strict(),
  })
  .strict();

const notReadyResponseSchema = z
  .object({
    status: z.literal("not_ready"),
    checks: z.union([
      z.object({ postgres: z.literal("down"), redis: z.literal("up") }).strict(),
      z.object({ postgres: z.literal("up"), redis: z.literal("down") }).strict(),
      z.object({ postgres: z.literal("down"), redis: z.literal("down") }).strict(),
    ]),
  })
  .strict();

export const readinessResponseSchema = z.discriminatedUnion("status", [
  readyResponseSchema,
  notReadyResponseSchema,
]);

export const emailSchema = z.string().trim().toLowerCase().email().max(254);
export const passwordSchema = z.string().min(12).max(128);
export const userStatusSchema = z.enum(["active", "suspended", "disabled"]);
export const merchantStatusSchema = z.enum(["active", "suspended"]);
export const membershipRoleSchema = z.enum(["owner", "admin", "viewer"]);
export const personNameSchema = z.string().trim().min(1).max(100);
export const currencyCodeSchema = z.string().regex(/^[A-Z]{3}$/);

export const registerRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    firstName: personNameSchema,
    lastName: personNameSchema,
    merchantName: z.string().trim().min(1).max(120),
  })
  .strict();

export const loginRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
  })
  .strict();

export const publicUserSchema = z
  .object({
    id: z.string().uuid(),
    email: emailSchema,
    firstName: personNameSchema,
    lastName: personNameSchema,
    status: userStatusSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const merchantSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(120),
    slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    defaultCurrency: currencyCodeSchema,
    status: merchantStatusSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const membershipSchema = z
  .object({
    merchant: merchantSchema,
    role: membershipRoleSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const authResponseSchema = z
  .object({
    user: publicUserSchema,
    memberships: z.array(membershipSchema),
    platformOperator: z.boolean().default(false),
  })
  .strict();

export const csrfResponseSchema = z.object({ csrfToken: z.string().min(32) }).strict();
export const errorResponseSchema = z
  .object({
    error: z.string().min(1),
  })
  .strict();

export const paymentStatusSchema = z.enum([
  "pending",
  "processing",
  "succeeded",
  "failed",
  "expired",
]);
export const paymentMethodSchema = z.enum(["card", "bank_transfer", "crypto", "unselected"]);
export const paymentProviderSchema = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
export const paymentFeeStatusSchema = z.enum(["known", "pending", "not_applicable"]);
export const monetaryValueSchema = z.string().regex(/^(0|[1-9]\d*)$/);
export const positiveMonetaryValueSchema = monetaryValueSchema.refine(
  (value) => BigInt(value) > 0n,
  "Amount must be positive",
);
export const paymentEventTypeSchema = z.enum(["created", "status_changed"]);
export const paymentSortSchema = z.enum(["created_at", "amount"]);
export const sortDirectionSchema = z.enum(["asc", "desc"]);
export const dashboardPresetSchema = z.enum(["7d", "30d", "90d"]);
export const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const paymentSummarySchema = z
  .object({
    id: z.string().uuid(),
    merchantId: z.string().uuid(),
    reference: z.string().min(1).max(64),
    amountMinor: positiveMonetaryValueSchema,
    feeMinor: monetaryValueSchema.nullable(),
    feeStatus: paymentFeeStatusSchema.default("known"),
    netAmountMinor: monetaryValueSchema.nullable(),
    currency: currencyCodeSchema,
    status: paymentStatusSchema,
    paymentMethod: paymentMethodSchema,
    provider: paymentProviderSchema,
    customerName: z.string().max(120).nullable(),
    customerEmail: emailSchema.nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    succeededAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export const paymentEventSchema = z
  .object({
    id: z.string().uuid(),
    paymentId: z.string().uuid(),
    previousStatus: paymentStatusSchema.nullable(),
    newStatus: paymentStatusSchema,
    eventType: paymentEventTypeSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const cryptoPaymentEvidenceSchema = z
  .object({
    networkName: z.string().min(1).max(120),
    chainId: z.string().regex(/^[0-9]+$/),
    chainInstanceId: z.string().min(1).max(140),
    tokenSymbol: z.literal("mUSDC"),
    tokenAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    receivingAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    amountTokenAtomic: z.string().regex(/^[0-9]+$/),
    amountTokenDisplay: z.string().min(1).max(64),
    txHash: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/)
      .nullable(),
    confirmationsObserved: z.number().int().nonnegative(),
    requiredConfirmations: z.number().int().positive().max(64),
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
    observedAt: z.string().datetime({ offset: true }).nullable(),
    confirmedAt: z.string().datetime({ offset: true }).nullable(),
    diagnosticCode: z.string().max(80).nullable(),
  })
  .strict();

export const paymentDetailsSchema = paymentSummarySchema
  .extend({
    events: z.array(paymentEventSchema),
    crypto: cryptoPaymentEvidenceSchema.nullable().default(null),
  })
  .strict();

export const revenuePointSchema = z
  .object({
    date: isoDateSchema,
    grossRevenueMinor: monetaryValueSchema,
  })
  .strict();

export const paymentMethodDistributionSchema = z
  .object({
    paymentMethod: paymentMethodSchema,
    paymentCount: z.number().int().nonnegative(),
    grossRevenueMinor: monetaryValueSchema,
  })
  .strict();

export const dashboardComparisonSchema = z
  .object({
    grossRevenueMinor: monetaryValueSchema,
    netRevenueMinor: monetaryValueSchema,
    netRevenueComplete: z.boolean().default(true),
    pendingFeePayments: z.number().int().nonnegative().default(0),
    totalPayments: z.number().int().nonnegative(),
    grossRevenueChangePercent: z.number().finite().nullable(),
    totalPaymentsChangePercent: z.number().finite().nullable(),
  })
  .strict();

export const dashboardMetricsSchema = z
  .object({
    merchantId: z.string().uuid(),
    currency: currencyCodeSchema,
    interval: z
      .object({
        start: z.string().datetime({ offset: true }),
        end: z.string().datetime({ offset: true }),
      })
      .strict(),
    grossRevenueMinor: monetaryValueSchema,
    netRevenueMinor: monetaryValueSchema,
    totalFeesMinor: monetaryValueSchema,
    netRevenueComplete: z.boolean().default(true),
    pendingFeePayments: z.number().int().nonnegative().default(0),
    totalPayments: z.number().int().nonnegative(),
    successfulPayments: z.number().int().nonnegative(),
    failedPayments: z.number().int().nonnegative(),
    pendingPayments: z.number().int().nonnegative(),
    successRate: z.number().min(0).max(100).nullable(),
    previousPeriod: dashboardComparisonSchema,
    revenueByDay: z.array(revenuePointSchema),
    paymentMethodDistribution: z.array(paymentMethodDistributionSchema),
    recentPayments: z.array(paymentSummarySchema),
  })
  .strict();

const paymentStatusListSchema = z
  .string()
  .transform((value) => value.split(",").filter(Boolean))
  .pipe(z.array(paymentStatusSchema).min(1));
const paymentMethodListSchema = z
  .string()
  .transform((value) => value.split(",").filter(Boolean))
  .pipe(z.array(paymentMethodSchema).min(1));

export const dashboardQuerySchema = z
  .object({
    preset: dashboardPresetSchema.optional(),
    start: isoDateSchema.optional(),
    end: isoDateSchema.optional(),
    currency: z.literal("USD").default("USD"),
  })
  .strict()
  .refine((value) => !(value.preset && (value.start || value.end)), {
    message: "Use either a preset or explicit dates",
  })
  .refine((value) => (!value.start && !value.end) || Boolean(value.start && value.end), {
    message: "Both start and end are required",
  });

export const paymentListQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(100).optional(),
    status: paymentStatusListSchema.optional(),
    paymentMethod: paymentMethodListSchema.optional(),
    currency: currencyCodeSchema.optional(),
    start: isoDateSchema.optional(),
    end: isoDateSchema.optional(),
    sort: paymentSortSchema.default("created_at"),
    direction: sortDirectionSchema.default("desc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()
  .refine((value) => (!value.start && !value.end) || Boolean(value.start && value.end), {
    message: "Both start and end are required",
  });

export const paymentListResponseSchema = z
  .object({
    items: z.array(paymentSummarySchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
  })
  .strict();

export const publicTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._~-]{16,128}$/);
export const paymentLinkEffectiveStatusSchema = z.enum(["active", "deactivated", "expired"]);
export const paymentLinkAmountSchema = monetaryValueSchema.refine((value) => {
  const amount = BigInt(value);
  return amount >= 100n && amount <= 100_000_000n;
}, "Amount must be between 100 and 100000000 minor units");

export const createPaymentLinkSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(500).nullable().optional(),
    amountMinor: paymentLinkAmountSchema,
    currency: z.literal("USD"),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();

export const paymentLinkSummarySchema = z
  .object({
    id: z.string().uuid(),
    merchantId: z.string().uuid(),
    reference: z.string().regex(/^plink_[a-f0-9]{24}$/),
    publicToken: publicTokenSchema,
    title: z.string().min(1).max(120),
    description: z.string().max(500).nullable(),
    amountMinor: paymentLinkAmountSchema,
    currency: z.literal("USD"),
    status: paymentLinkEffectiveStatusSchema,
    expiresAt: z.string().datetime({ offset: true }).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    deactivatedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export const paymentLinkDetailsSchema = paymentLinkSummarySchema
  .extend({ associatedPayments: z.array(paymentSummarySchema) })
  .strict();

export const paymentLinkListQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(100).optional(),
    status: paymentLinkEffectiveStatusSchema.optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const paymentLinkListResponseSchema = z
  .object({
    items: z.array(paymentLinkSummarySchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
  })
  .strict();

export const publicPaymentLinkSchema = z
  .object({
    merchantName: z.string().min(1).max(120),
    title: z.string().min(1).max(120),
    description: z.string().max(500).nullable(),
    amountMinor: paymentLinkAmountSchema,
    currency: z.literal("USD"),
    status: paymentLinkEffectiveStatusSchema,
    checkoutMode: z
      .enum(["sandbox", "stripe_test", "local_simulator", "local_crypto"])
      .default("local_simulator"),
    expiresAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export const checkoutInitiationSchema = z
  .object({
    customerEmail: emailSchema.nullable().optional(),
  })
  .strict();

export const checkoutInitiationResponseSchema = z
  .object({
    checkoutToken: publicTokenSchema,
    status: z.literal("pending"),
    expiresAt: z.string().datetime({ offset: true }),
    mode: z
      .enum(["sandbox", "stripe_test", "local_simulator", "local_crypto"])
      .default("local_simulator"),
    providerStatus: z
      .enum([
        "not_applicable",
        "creating",
        "created",
        "failed",
        "indeterminate",
        "reconciliation_required",
      ])
      .default("not_applicable"),
    redirectUrl: z.string().url().nullable().default(null),
  })
  .strict()
  .refine((value) => {
    if (value.providerStatus !== "created" || value.redirectUrl === null) {
      return (
        value.mode === "sandbox" || value.providerStatus !== "created" || value.redirectUrl !== null
      );
    }
    if (value.mode === "stripe_test") {
      return /^https:\/\/checkout\.stripe\.com(?:\/|$)/u.test(value.redirectUrl);
    }
    if (value.mode === "local_simulator") {
      return /^https?:\/\/[^/\s]+\/simulator\/checkout\/cs_sim_[A-Za-z0-9_-]+$/u.test(
        value.redirectUrl,
      );
    }
    if (value.mode === "local_crypto") {
      return /^https?:\/\/[^/\s]+\/crypto\/checkout\/cs_crypto_[A-Za-z0-9_-]+$/u.test(
        value.redirectUrl,
      );
    }
    return false;
  }, "Created provider checkouts require a mode-appropriate redirect URL");

export const checkoutPublicStatusSchema = z
  .object({
    status: paymentStatusSchema,
    amountMinor: paymentLinkAmountSchema,
    currency: z.literal("USD"),
    paymentTitle: z.string().min(1).max(120),
    merchantName: z.string().min(1).max(120),
    expiresAt: z.string().datetime({ offset: true }),
    providerStatus: z
      .enum([
        "not_applicable",
        "creating",
        "created",
        "failed",
        "indeterminate",
        "reconciliation_required",
      ])
      .default("not_applicable"),
  })
  .strict();

export const idempotencyConflictSchema = z
  .object({
    error: z.literal("Idempotency key already used with different request data"),
  })
  .strict();

export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type PublicUser = z.infer<typeof publicUserSchema>;
export type Merchant = z.infer<typeof merchantSchema>;
export type Membership = z.infer<typeof membershipSchema>;
export type AuthResponse = z.infer<typeof authResponseSchema>;
export type CsrfResponse = z.infer<typeof csrfResponseSchema>;
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
export type PaymentStatus = z.infer<typeof paymentStatusSchema>;
export type PaymentMethod = z.infer<typeof paymentMethodSchema>;
export type PaymentFeeStatus = z.infer<typeof paymentFeeStatusSchema>;
export type PaymentSummary = z.infer<typeof paymentSummarySchema>;
export type PaymentDetails = z.infer<typeof paymentDetailsSchema>;
export type PaymentEvent = z.infer<typeof paymentEventSchema>;
export type DashboardMetrics = z.infer<typeof dashboardMetricsSchema>;
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;
export type DashboardPreset = z.infer<typeof dashboardPresetSchema>;
export type PaymentListQuery = z.infer<typeof paymentListQuerySchema>;
export type PaymentListResponse = z.infer<typeof paymentListResponseSchema>;
export type PaymentLinkEffectiveStatus = z.infer<typeof paymentLinkEffectiveStatusSchema>;
export type CreatePaymentLink = z.infer<typeof createPaymentLinkSchema>;
export type PaymentLinkSummary = z.infer<typeof paymentLinkSummarySchema>;
export type PaymentLinkDetails = z.infer<typeof paymentLinkDetailsSchema>;
export type PaymentLinkListQuery = z.infer<typeof paymentLinkListQuerySchema>;
export type PaymentLinkListResponse = z.infer<typeof paymentLinkListResponseSchema>;
export type PublicPaymentLink = z.infer<typeof publicPaymentLinkSchema>;
export type CheckoutInitiation = z.infer<typeof checkoutInitiationSchema>;
export type CheckoutInitiationResponse = z.infer<typeof checkoutInitiationResponseSchema>;
export type CheckoutPublicStatus = z.infer<typeof checkoutPublicStatusSchema>;

export * from "./insights.js";
export * from "./operations.js";
export * from "./merchant-pages.js";
