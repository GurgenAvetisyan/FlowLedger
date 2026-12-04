import { z } from "zod";

const uuidSchema = z.string().uuid();
const isoDatetimeSchema = z.string().datetime({ offset: true });
const emailSchema = z.string().trim().toLowerCase().email().max(254);
const passwordSchema = z.string().min(12).max(128);
const personNameSchema = z.string().trim().min(1).max(100);
const currencyCodeSchema = z.string().regex(/^[A-Z]{3}$/);
const userStatusSchema = z.enum(["active", "suspended", "disabled"]);
const merchantStatusSchema = z.enum(["active", "suspended"]);
const membershipRoleSchema = z.enum(["owner", "admin", "viewer"]);
const paymentStatusSchema = z.enum(["pending", "processing", "succeeded", "failed", "expired"]);
const paymentMethodSchema = z.enum(["card", "bank_transfer", "crypto", "unselected"]);
const paymentProviderSchema = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
const paymentFeeStatusSchema = z.enum(["known", "pending", "not_applicable"]);
const monetaryValueSchema = z.string().regex(/^(0|[1-9]\d*)$/);
const positiveMonetaryValueSchema = monetaryValueSchema.refine(
  (value) => BigInt(value) > 0n,
  "Amount must be positive",
);
const sortDirectionSchema = z.enum(["asc", "desc"]);

const paymentStatusFilterListSchema = z
  .string()
  .transform((value) => value.split(",").filter(Boolean))
  .pipe(z.array(paymentStatusSchema).min(1));

const booleanQueryFlagSchema = z.enum(["true", "false"]).transform((value) => value === "true");

const publicUserDtoSchema = z
  .object({
    id: uuidSchema,
    email: emailSchema,
    firstName: personNameSchema,
    lastName: personNameSchema,
    status: userStatusSchema,
    createdAt: isoDatetimeSchema,
  })
  .strict();

const merchantDtoSchema = z
  .object({
    id: uuidSchema,
    name: z.string().min(1).max(120),
    slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    defaultCurrency: currencyCodeSchema,
    status: merchantStatusSchema,
    createdAt: isoDatetimeSchema,
  })
  .strict();

const paymentSummaryDtoSchema = z
  .object({
    id: uuidSchema,
    merchantId: uuidSchema,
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
    createdAt: isoDatetimeSchema,
    updatedAt: isoDatetimeSchema,
    succeededAt: isoDatetimeSchema.nullable(),
  })
  .strict();

const paymentListDtoSchema = z
  .object({
    items: z.array(paymentSummaryDtoSchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
  })
  .strict();

export const providerOperationStatusSchema = z.enum([
  "creating",
  "created",
  "failed",
  "indeterminate",
  "reconciliation_required",
  "expired",
]);

export const cryptoPaymentSourceFilterSchema = z.enum(["all", "local_crypto", "sandbox"]);

export const cryptoOverviewQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(100).optional(),
    status: paymentStatusFilterListSchema.optional(),
    source: cryptoPaymentSourceFilterSchema.default("all"),
    investigationOnly: booleanQueryFlagSchema.optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const cryptoNetworkInfoSchema = z
  .object({
    sandbox: z.literal(true),
    networkName: z.string().min(1).max(120),
    chainId: z.string().regex(/^[0-9]+$/),
    tokenSymbol: z.literal("mUSDC"),
    tokenName: z.string().min(1).max(120),
    tokenDecimals: z.literal(6),
    configured: z.boolean(),
    activeCheckoutProvider: z.boolean(),
    requiredConfirmations: z.number().int().min(1).max(64),
    demoFundingEnabled: z.boolean(),
    activeChainInstanceId: z.string().min(1).max(140).nullable(),
    tokenAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .nullable(),
    disclosure: z.string().min(1).max(400),
  })
  .strict();

export const cryptoOverviewSummarySchema = z
  .object({
    confirmedVolumeMinor: monetaryValueSchema,
    confirmedTokenAtomic: monetaryValueSchema,
    confirmedTokenDisplay: z.string().min(1).max(64),
    confirmedCount: z.number().int().nonnegative(),
    pendingCount: z.number().int().nonnegative(),
    processingCount: z.number().int().nonnegative(),
    pendingVolumeMinor: monetaryValueSchema,
    investigationCount: z.number().int().nonnegative(),
    blockchainBackedCount: z.number().int().nonnegative(),
    seededSandboxCount: z.number().int().nonnegative(),
    totalCount: z.number().int().nonnegative(),
  })
  .strict();

export const cryptoPaymentEvidenceSummarySchema = z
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
    observedAt: isoDatetimeSchema.nullable(),
    confirmedAt: isoDatetimeSchema.nullable(),
    diagnosticCode: z.string().max(80).nullable(),
    evidenceCount: z.number().int().nonnegative(),
  })
  .strict();

export const cryptoPaymentItemSchema = z
  .object({
    id: uuidSchema,
    merchantId: uuidSchema,
    reference: z.string().min(1).max(64),
    amountMinor: positiveMonetaryValueSchema,
    currency: currencyCodeSchema,
    status: paymentStatusSchema,
    provider: paymentProviderSchema,
    isBlockchainBacked: z.boolean(),
    customerName: z.string().max(120).nullable(),
    customerEmail: emailSchema.nullable(),
    createdAt: isoDatetimeSchema,
    updatedAt: isoDatetimeSchema,
    succeededAt: isoDatetimeSchema.nullable(),
    providerSessionStatus: providerOperationStatusSchema.nullable(),
    investigationRequired: z.boolean(),
    crypto: cryptoPaymentEvidenceSummarySchema.nullable(),
  })
  .strict()
  .refine(
    (value) => (value.isBlockchainBacked ? value.crypto !== null : value.crypto === null),
    "Blockchain evidence must be present only for blockchain-backed crypto payments",
  );

export const cryptoOverviewResponseSchema = z
  .object({
    merchantId: uuidSchema,
    currency: z.literal("USD"),
    network: cryptoNetworkInfoSchema,
    summary: cryptoOverviewSummarySchema,
    items: z.array(cryptoPaymentItemSchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
  })
  .strict();

export const customerSortSchema = z.enum([
  "last_payment_at",
  "confirmed_volume",
  "payment_count",
  "email",
]);

export const customerListQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(100).optional(),
    sort: customerSortSchema.default("last_payment_at"),
    direction: sortDirectionSchema.default("desc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const customerSummarySchema = z
  .object({
    email: emailSchema,
    name: z.string().max(120).nullable(),
    confirmedVolumeMinor: monetaryValueSchema,
    currency: currencyCodeSchema,
    confirmedPaymentCount: z.number().int().nonnegative(),
    totalPaymentCount: z.number().int().positive(),
    lastPaymentAt: isoDatetimeSchema,
    firstPaymentAt: isoDatetimeSchema,
  })
  .strict();

export const customerListResponseSchema = z
  .object({
    merchantId: uuidSchema,
    currency: z.literal("USD"),
    items: z.array(customerSummarySchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
    anonymousPaymentCount: z.number().int().nonnegative(),
  })
  .strict();

export const customerDetailQuerySchema = z
  .object({
    email: emailSchema,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict();

export const customerDetailResponseSchema = z
  .object({
    merchantId: uuidSchema,
    customer: customerSummarySchema,
    payments: paymentListDtoSchema,
  })
  .strict();

export const knownPaymentProviderIdSchema = z.enum([
  "local_simulator",
  "stripe_test",
  "local_crypto",
]);

export const merchantTeamMemberSchema = z
  .object({
    userId: uuidSchema,
    displayName: z.string().min(1).max(201),
    email: emailSchema.nullable(),
    role: membershipRoleSchema,
    joinedAt: isoDatetimeSchema,
    isCurrentUser: z.boolean(),
  })
  .strict();

export const providerStatusSummarySchema = z
  .object({
    providerId: knownPaymentProviderIdSchema,
    label: z.string().min(1).max(80),
    configured: z.boolean(),
    availableForCheckout: z.boolean(),
    availableForReconciliation: z.boolean(),
    supportsWebhooks: z.boolean(),
    supportsFeeSync: z.boolean(),
  })
  .strict();

export const settingsPaymentConfigSchema = z
  .object({
    sandboxMode: z.literal(true),
    activeCheckoutProvider: knownPaymentProviderIdSchema,
    providers: z.array(providerStatusSummarySchema),
    crypto: z
      .object({
        networkName: z.string().min(1).max(120),
        chainId: z.string().regex(/^[0-9]+$/),
        tokenSymbol: z.literal("mUSDC"),
        tokenName: z.string().min(1).max(120),
        tokenDecimals: z.literal(6),
        configured: z.boolean(),
        requiredConfirmations: z.number().int().min(1).max(64),
        demoFundingEnabled: z.boolean(),
        disclosure: z.string().min(1).max(400),
      })
      .strict(),
  })
  .strict();

export const merchantSettingsResponseSchema = z
  .object({
    merchant: merchantDtoSchema,
    currentRole: membershipRoleSchema,
    canEditMerchantProfile: z.boolean(),
    platformOperator: z.boolean(),
    memberVisibility: z.enum(["full", "minimized"]),
    teamMembers: z.array(merchantTeamMemberSchema),
    paymentConfiguration: settingsPaymentConfigSchema,
  })
  .strict();

export const updateMerchantProfileRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
  })
  .strict();

export const updateUserProfileRequestSchema = z
  .object({
    firstName: personNameSchema,
    lastName: personNameSchema,
  })
  .strict();

export const updateUserProfileResponseSchema = z
  .object({
    user: publicUserDtoSchema,
  })
  .strict();

export const changePasswordRequestSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: passwordSchema,
  })
  .strict()
  .refine((value) => value.newPassword !== value.currentPassword, {
    message: "New password must differ from current password",
    path: ["newPassword"],
  });

export const changePasswordResponseSchema = z
  .object({
    status: z.literal("password_changed"),
    reauthenticationRequired: z.literal(true),
  })
  .strict();

export type ProviderOperationStatus = z.infer<typeof providerOperationStatusSchema>;
export type CryptoPaymentSourceFilter = z.infer<typeof cryptoPaymentSourceFilterSchema>;
export type CryptoOverviewQuery = z.infer<typeof cryptoOverviewQuerySchema>;
export type CryptoNetworkInfo = z.infer<typeof cryptoNetworkInfoSchema>;
export type CryptoOverviewSummary = z.infer<typeof cryptoOverviewSummarySchema>;
export type CryptoPaymentEvidenceSummary = z.infer<typeof cryptoPaymentEvidenceSummarySchema>;
export type CryptoPaymentItem = z.infer<typeof cryptoPaymentItemSchema>;
export type CryptoOverviewResponse = z.infer<typeof cryptoOverviewResponseSchema>;

export type CustomerSort = z.infer<typeof customerSortSchema>;
export type CustomerListQuery = z.infer<typeof customerListQuerySchema>;
export type CustomerSummary = z.infer<typeof customerSummarySchema>;
export type CustomerListResponse = z.infer<typeof customerListResponseSchema>;
export type CustomerDetailQuery = z.infer<typeof customerDetailQuerySchema>;
export type CustomerDetailResponse = z.infer<typeof customerDetailResponseSchema>;

export type MerchantTeamMember = z.infer<typeof merchantTeamMemberSchema>;
export type ProviderStatusSummary = z.infer<typeof providerStatusSummarySchema>;
export type SettingsPaymentConfig = z.infer<typeof settingsPaymentConfigSchema>;
export type MerchantSettingsResponse = z.infer<typeof merchantSettingsResponseSchema>;
export type UpdateMerchantProfileRequest = z.infer<typeof updateMerchantProfileRequestSchema>;
export type UpdateUserProfileRequest = z.infer<typeof updateUserProfileRequestSchema>;
export type UpdateUserProfileResponse = z.infer<typeof updateUserProfileResponseSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;
export type ChangePasswordResponse = z.infer<typeof changePasswordResponseSchema>;
