import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  bigint,
  foreignKey,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const userStatus = pgEnum("user_status", ["active", "suspended", "disabled"]);
export const merchantStatus = pgEnum("merchant_status", ["active", "suspended"]);
export const membershipRole = pgEnum("membership_role", ["owner", "admin", "viewer"]);
export const paymentStatus = pgEnum("payment_status", [
  "pending",
  "processing",
  "succeeded",
  "failed",
  "expired",
]);
export const paymentMethod = pgEnum("payment_method", [
  "card",
  "bank_transfer",
  "crypto",
  "unselected",
]);
export const paymentEventType = pgEnum("payment_event_type", ["created", "status_changed"]);
export const paymentLinkStatus = pgEnum("payment_link_status", ["active", "deactivated"]);
export const checkoutSessionStatus = pgEnum("checkout_session_status", ["pending", "expired"]);
export const paymentFeeStatus = pgEnum("payment_fee_status", [
  "known",
  "pending",
  "not_applicable",
]);
export const providerOperationStatus = pgEnum("provider_operation_status", [
  "creating",
  "created",
  "failed",
  "indeterminate",
  "reconciliation_required",
  "expired",
]);
export const webhookProcessingOutcome = pgEnum("webhook_processing_outcome", [
  "received",
  "processed",
  "ignored",
  "quarantined",
  "retryable_failure",
]);
export const cryptoConfirmationState = pgEnum("crypto_confirmation_state", [
  "observed",
  "confirming",
  "confirmed",
  "orphaned",
  "mismatched",
  "investigation_required",
]);
export const cryptoSubmissionState = pgEnum("crypto_submission_state", [
  "intent_recorded",
  "broadcast",
  "mined",
  "failed",
  "ambiguous",
]);
export const insightsProviderMode = pgEnum("insights_provider_mode", [
  "rules",
  "ollama",
  "openai_compatible",
]);
export const insightsSnapshotStatus = pgEnum("insights_snapshot_status", [
  "pending",
  "ready",
  "failed",
]);
export const platformOperatorRole = pgEnum("platform_operator_role", ["operator"]);
export const platformOperatorStatus = pgEnum("platform_operator_status", ["active", "revoked"]);
export const operationsInvestigationStatus = pgEnum("operations_investigation_status", [
  "queued",
  "running",
  "completed",
  "completed_with_fallback",
  "inconclusive",
  "failed",
  "cancelled",
  "timed_out",
]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    passwordHash: text("password_hash").notNull(),
    status: userStatus("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("users_email_unique").on(table.email),
    check("users_email_normalized", sql`${table.email} = lower(btrim(${table.email}))`),
    check("users_email_valid", sql`length(${table.email}) between 3 and 254`),
    check("users_first_name_valid", sql`length(btrim(${table.firstName})) between 1 and 100`),
    check("users_last_name_valid", sql`length(btrim(${table.lastName})) between 1 and 100`),
    check("users_password_hash_not_blank", sql`length(${table.passwordHash}) > 0`),
  ],
);

export const merchants = pgTable(
  "merchants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    defaultCurrency: text("default_currency").notNull(),
    status: merchantStatus("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("merchants_slug_unique").on(table.slug),
    check("merchants_name_valid", sql`length(btrim(${table.name})) between 1 and 120`),
    check("merchants_default_currency_valid", sql`${table.defaultCurrency} ~ '^[A-Z]{3}$'`),
  ],
);

export const merchantMembers = pgTable(
  "merchant_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: uuid("merchant_id")
      .notNull()
      .references(() => merchants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: membershipRole("role").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("merchant_members_merchant_user_unique").on(table.merchantId, table.userId),
    index("merchant_members_user_merchant_idx").on(table.userId, table.merchantId),
    index("merchant_members_merchant_role_idx").on(table.merchantId, table.role),
  ],
);

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: uuid("merchant_id")
      .notNull()
      .references(() => merchants.id, { onDelete: "cascade" }),
    reference: text("reference").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    feeMinor: bigint("fee_minor", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    feeStatus: paymentFeeStatus("fee_status").notNull().default("known"),
    currency: text("currency").notNull(),
    status: paymentStatus("status").notNull().default("pending"),
    paymentMethod: paymentMethod("payment_method").notNull(),
    provider: text("provider").notNull(),
    customerName: text("customer_name"),
    customerEmail: text("customer_email"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    succeededAt: timestamp("succeeded_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("payments_reference_unique").on(table.reference),
    uniqueIndex("payments_id_merchant_amount_currency_unique").on(
      table.id,
      table.merchantId,
      table.amountMinor,
      table.currency,
    ),
    check("payments_reference_valid", sql`${table.reference} ~ '^pay_[A-Za-z0-9_]{8,56}$'`),
    check("payments_amount_positive", sql`${table.amountMinor} > 0`),
    check("payments_fee_nonnegative", sql`${table.feeMinor} >= 0`),
    check("payments_fee_not_above_amount", sql`${table.feeMinor} <= ${table.amountMinor}`),
    check(
      "payments_fee_status_consistent",
      sql`${table.feeStatus} <> 'pending' or ${table.feeMinor} = 0`,
    ),
    check("payments_currency_valid", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("payments_provider_valid", sql`${table.provider} ~ '^[a-z][a-z0-9_]{1,31}$'`),
    check(
      "payments_customer_name_valid",
      sql`${table.customerName} is null or length(btrim(${table.customerName})) between 1 and 120`,
    ),
    check(
      "payments_customer_email_valid",
      sql`${table.customerEmail} is null or (${table.customerEmail} = lower(btrim(${table.customerEmail})) and length(${table.customerEmail}) between 3 and 254)`,
    ),
    check(
      "payments_succeeded_timestamp_consistent",
      sql`(${table.status} = 'succeeded' and ${table.succeededAt} is not null) or (${table.status} <> 'succeeded' and ${table.succeededAt} is null)`,
    ),
    index("payments_merchant_created_id_idx").on(table.merchantId, table.createdAt, table.id),
    index("payments_merchant_status_created_idx").on(
      table.merchantId,
      table.status,
      table.createdAt,
    ),
    index("payments_merchant_currency_succeeded_idx").on(
      table.merchantId,
      table.currency,
      table.succeededAt,
    ),
    index("payments_merchant_amount_id_idx").on(table.merchantId, table.amountMinor, table.id),
    index("payments_status_fee_updated_idx").on(table.status, table.feeStatus, table.updatedAt),
  ],
);

export const paymentEvents = pgTable(
  "payment_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paymentId: uuid("payment_id")
      .notNull()
      .references(() => payments.id, { onDelete: "cascade" }),
    previousStatus: paymentStatus("previous_status"),
    newStatus: paymentStatus("new_status").notNull(),
    eventType: paymentEventType("event_type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "payment_events_shape_valid",
      sql`(${table.eventType} = 'created' and ${table.previousStatus} is null) or (${table.eventType} = 'status_changed' and ${table.previousStatus} is not null and ${table.previousStatus} <> ${table.newStatus})`,
    ),
    index("payment_events_payment_created_id_idx").on(table.paymentId, table.createdAt, table.id),
  ],
);

export const paymentLinks = pgTable(
  "payment_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: uuid("merchant_id")
      .notNull()
      .references(() => merchants.id, { onDelete: "cascade" }),
    reference: text("reference").notNull(),
    publicToken: text("public_token").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull().default("USD"),
    status: paymentLinkStatus("status").notNull().default("active"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("payment_links_reference_unique").on(table.reference),
    uniqueIndex("payment_links_public_token_unique").on(table.publicToken),
    uniqueIndex("payment_links_id_merchant_amount_currency_unique").on(
      table.id,
      table.merchantId,
      table.amountMinor,
      table.currency,
    ),
    check("payment_links_reference_valid", sql`${table.reference} ~ '^plink_[a-f0-9]{24}$'`),
    check("payment_links_public_token_valid", sql`${table.publicToken} ~ '^[A-Za-z0-9_-]{32}$'`),
    check(
      "payment_links_title_valid",
      sql`${table.title} = btrim(${table.title}) and length(${table.title}) between 1 and 120`,
    ),
    check(
      "payment_links_description_valid",
      sql`${table.description} is null or (${table.description} = btrim(${table.description}) and length(${table.description}) between 1 and 500)`,
    ),
    check("payment_links_amount_valid", sql`${table.amountMinor} between 100 and 100000000`),
    check("payment_links_currency_usd", sql`${table.currency} = 'USD'`),
    check(
      "payment_links_expiration_valid",
      sql`${table.expiresAt} is null or ${table.expiresAt} > ${table.createdAt}`,
    ),
    check(
      "payment_links_deactivation_consistent",
      sql`(${table.status} = 'active' and ${table.deactivatedAt} is null) or (${table.status} = 'deactivated' and ${table.deactivatedAt} is not null)`,
    ),
    index("payment_links_merchant_created_id_idx").on(table.merchantId, table.createdAt, table.id),
    index("payment_links_merchant_status_created_idx").on(
      table.merchantId,
      table.status,
      table.createdAt,
    ),
  ],
);

export const checkoutSessions = pgTable(
  "checkout_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paymentLinkId: uuid("payment_link_id").notNull(),
    merchantId: uuid("merchant_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    publicToken: text("public_token").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    status: checkoutSessionStatus("status").notNull().default("pending"),
    customerEmail: text("customer_email"),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("checkout_sessions_payment_unique").on(table.paymentId),
    uniqueIndex("checkout_sessions_public_token_unique").on(table.publicToken),
    uniqueIndex("checkout_sessions_link_idempotency_unique").on(
      table.paymentLinkId,
      table.idempotencyKey,
    ),
    foreignKey({
      columns: [table.paymentLinkId, table.merchantId, table.amountMinor, table.currency],
      foreignColumns: [
        paymentLinks.id,
        paymentLinks.merchantId,
        paymentLinks.amountMinor,
        paymentLinks.currency,
      ],
      name: "checkout_sessions_link_snapshot_fk",
    }).onDelete("restrict"),
    foreignKey({
      columns: [table.paymentId, table.merchantId, table.amountMinor, table.currency],
      foreignColumns: [payments.id, payments.merchantId, payments.amountMinor, payments.currency],
      name: "checkout_sessions_payment_snapshot_fk",
    }).onDelete("restrict"),
    check(
      "checkout_sessions_public_token_valid",
      sql`${table.publicToken} ~ '^[A-Za-z0-9_-]{32}$'`,
    ),
    check(
      "checkout_sessions_idempotency_key_valid",
      sql`${table.idempotencyKey} ~ '^[A-Za-z0-9._~-]{16,128}$'`,
    ),
    check(
      "checkout_sessions_fingerprint_valid",
      sql`${table.requestFingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "checkout_sessions_customer_email_valid",
      sql`${table.customerEmail} is null or (${table.customerEmail} = lower(btrim(${table.customerEmail})) and length(${table.customerEmail}) between 3 and 254)`,
    ),
    check("checkout_sessions_amount_valid", sql`${table.amountMinor} between 100 and 100000000`),
    check("checkout_sessions_currency_usd", sql`${table.currency} = 'USD'`),
    check("checkout_sessions_expiration_valid", sql`${table.expiresAt} > ${table.createdAt}`),
    index("checkout_sessions_link_created_id_idx").on(
      table.paymentLinkId,
      table.createdAt,
      table.id,
    ),
    index("checkout_sessions_merchant_created_idx").on(table.merchantId, table.createdAt),
    index("checkout_sessions_status_expires_idx").on(table.status, table.expiresAt),
    uniqueIndex("checkout_sessions_id_payment_merchant_unique").on(
      table.id,
      table.paymentId,
      table.merchantId,
    ),
  ],
);

export const paymentProviderSessions = pgTable(
  "payment_provider_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    checkoutSessionId: uuid("checkout_session_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    merchantId: uuid("merchant_id").notNull(),
    provider: text("provider").notNull(),
    providerIdempotencyKey: text("provider_idempotency_key").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    status: providerOperationStatus("status").notNull().default("creating"),
    providerSessionId: text("provider_session_id"),
    providerPaymentIntentId: text("provider_payment_intent_id"),
    checkoutUrl: text("checkout_url"),
    providerExpiresAt: timestamp("provider_expires_at", { withTimezone: true }),
    firstAttemptAt: timestamp("first_attempt_at", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("payment_provider_sessions_checkout_unique").on(table.checkoutSessionId),
    uniqueIndex("payment_provider_sessions_payment_unique").on(table.paymentId),
    uniqueIndex("payment_provider_sessions_idempotency_unique").on(
      table.provider,
      table.providerIdempotencyKey,
    ),
    uniqueIndex("payment_provider_sessions_provider_session_unique").on(
      table.provider,
      table.providerSessionId,
    ),
    uniqueIndex("payment_provider_sessions_payment_intent_unique").on(
      table.provider,
      table.providerPaymentIntentId,
    ),
    foreignKey({
      columns: [table.checkoutSessionId, table.paymentId, table.merchantId],
      foreignColumns: [
        checkoutSessions.id,
        checkoutSessions.paymentId,
        checkoutSessions.merchantId,
      ],
      name: "payment_provider_sessions_checkout_payment_merchant_fk",
    }).onDelete("restrict"),
    check(
      "payment_provider_sessions_provider_valid",
      sql`${table.provider} ~ '^[a-z][a-z0-9_]{1,31}$'`,
    ),
    check(
      "payment_provider_sessions_idempotency_valid",
      sql`length(${table.providerIdempotencyKey}) between 16 and 255`,
    ),
    check(
      "payment_provider_sessions_fingerprint_valid",
      sql`${table.requestFingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "payment_provider_sessions_created_shape",
      sql`${table.status} <> 'created' or (${table.providerSessionId} is not null and ${table.checkoutUrl} is not null and ${table.providerExpiresAt} is not null)`,
    ),
    index("payment_provider_sessions_merchant_created_idx").on(table.merchantId, table.createdAt),
    index("payment_provider_sessions_status_updated_idx").on(table.status, table.updatedAt),
  ],
);

export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    providerEventId: text("provider_event_id").notNull(),
    eventType: text("event_type").notNull(),
    providerObjectId: text("provider_object_id"),
    outcome: webhookProcessingOutcome("outcome").notNull().default("received"),
    diagnosticCode: text("diagnostic_code"),
    attemptCount: bigint("attempt_count", { mode: "number" }).notNull().default(1),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("webhook_events_provider_event_unique").on(table.provider, table.providerEventId),
    check("webhook_events_provider_valid", sql`${table.provider} ~ '^[a-z][a-z0-9_]{1,31}$'`),
    check("webhook_events_event_id_valid", sql`length(${table.providerEventId}) between 3 and 255`),
    check("webhook_events_type_valid", sql`length(${table.eventType}) between 3 and 255`),
    check("webhook_events_attempt_positive", sql`${table.attemptCount} > 0`),
    check(
      "webhook_events_diagnostic_bounded",
      sql`${table.diagnosticCode} is null or length(${table.diagnosticCode}) between 1 and 80`,
    ),
    check(
      "webhook_events_processed_consistent",
      sql`(${table.outcome} in ('processed', 'ignored', 'quarantined') and ${table.processedAt} is not null) or (${table.outcome} in ('received', 'retryable_failure') and ${table.processedAt} is null)`,
    ),
    index("webhook_events_outcome_last_attempt_idx").on(table.outcome, table.lastAttemptAt),
  ],
);

export const simulatorCheckoutStates = pgTable(
  "simulator_checkout_states",
  {
    providerSessionId: text("provider_session_id").primaryKey(),
    checkoutSessionId: uuid("checkout_session_id")
      .notNull()
      .references(() => checkoutSessions.id, { onDelete: "restrict" }),
    paymentId: uuid("payment_id").notNull(),
    merchantId: uuid("merchant_id").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    checkoutState: text("checkout_state").notNull(),
    paymentState: text("payment_state").notNull(),
    paymentIntentId: text("payment_intent_id"),
    feeMinor: bigint("fee_minor", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    feeKnown: boolean("fee_known").notNull().default(false),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("simulator_checkout_states_checkout_unique").on(table.checkoutSessionId),
    uniqueIndex("simulator_checkout_states_payment_unique").on(table.paymentId),
    check(
      "simulator_checkout_states_session_id",
      sql`${table.providerSessionId} ~ '^cs_sim_[A-Za-z0-9_-]+$'`,
    ),
    check("simulator_checkout_states_amount_positive", sql`${table.amountMinor} > 0`),
    check("simulator_checkout_states_fee_nonnegative", sql`${table.feeMinor} >= 0`),
    check("simulator_checkout_states_currency_usd", sql`${table.currency} = 'USD'`),
    check(
      "simulator_checkout_states_checkout_state",
      sql`${table.checkoutState} in ('open', 'complete', 'expired')`,
    ),
    check(
      "simulator_checkout_states_payment_state",
      sql`${table.paymentState} in ('unpaid', 'paid', 'no_payment_required')`,
    ),
    index("simulator_checkout_states_merchant_idx").on(table.merchantId, table.createdAt),
  ],
);

export const cryptoChainDeployments = pgTable(
  "crypto_chain_deployments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    chainId: bigint("chain_id", { mode: "bigint" }).notNull(),
    chainInstanceId: text("chain_instance_id").notNull(),
    tokenAddress: text("token_address").notNull(),
    tokenSymbol: text("token_symbol").notNull().default("mUSDC"),
    tokenDecimals: bigint("token_decimals", { mode: "number" }).notNull().default(6),
    tokenName: text("token_name").notNull().default("FlowLedger Test USD"),
    deployerAddress: text("deployer_address").notNull(),
    deploymentTxHash: text("deployment_tx_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("crypto_chain_deployments_instance_unique").on(table.chainInstanceId),
    uniqueIndex("crypto_chain_deployments_chain_token_unique").on(
      table.chainId,
      table.chainInstanceId,
      table.tokenAddress,
    ),
    check("crypto_chain_deployments_chain_local", sql`${table.chainId} = 31337`),
    check(
      "crypto_chain_deployments_instance_valid",
      sql`${table.chainInstanceId} ~ '^flchain_[A-Za-z0-9_-]{8,120}$'`,
    ),
    check(
      "crypto_chain_deployments_token_address",
      sql`${table.tokenAddress} ~ '^0x[a-fA-F0-9]{40}$'`,
    ),
    check(
      "crypto_chain_deployments_deployer_address",
      sql`${table.deployerAddress} ~ '^0x[a-fA-F0-9]{40}$'`,
    ),
    check("crypto_chain_deployments_decimals_six", sql`${table.tokenDecimals} = 6`),
    check("crypto_chain_deployments_symbol_musdc", sql`${table.tokenSymbol} = 'mUSDC'`),
  ],
);

export const cryptoPaymentIntents = pgTable(
  "crypto_payment_intents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    providerSessionId: text("provider_session_id").notNull(),
    checkoutSessionId: uuid("checkout_session_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    merchantId: uuid("merchant_id").notNull(),
    chainDeploymentId: uuid("chain_deployment_id")
      .notNull()
      .references(() => cryptoChainDeployments.id, { onDelete: "restrict" }),
    chainId: bigint("chain_id", { mode: "bigint" }).notNull(),
    chainInstanceId: text("chain_instance_id").notNull(),
    tokenAddress: text("token_address").notNull(),
    receivingAddress: text("receiving_address").notNull(),
    amountUsdMinor: bigint("amount_usd_minor", { mode: "bigint" }).notNull(),
    amountTokenAtomic: bigint("amount_token_atomic", { mode: "bigint" }).notNull(),
    requiredConfirmations: bigint("required_confirmations", { mode: "number" })
      .notNull()
      .default(3),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("crypto_payment_intents_session_unique").on(table.providerSessionId),
    uniqueIndex("crypto_payment_intents_checkout_unique").on(table.checkoutSessionId),
    uniqueIndex("crypto_payment_intents_payment_unique").on(table.paymentId),
    uniqueIndex("crypto_payment_intents_receiving_unique").on(
      table.chainInstanceId,
      table.receivingAddress,
    ),
    foreignKey({
      columns: [table.checkoutSessionId, table.paymentId, table.merchantId],
      foreignColumns: [
        checkoutSessions.id,
        checkoutSessions.paymentId,
        checkoutSessions.merchantId,
      ],
      name: "crypto_payment_intents_checkout_payment_merchant_fk",
    }).onDelete("restrict"),
    check(
      "crypto_payment_intents_session_id",
      sql`${table.providerSessionId} ~ '^cs_crypto_[A-Za-z0-9_-]+$'`,
    ),
    check("crypto_payment_intents_chain_local", sql`${table.chainId} = 31337`),
    check(
      "crypto_payment_intents_token_address",
      sql`${table.tokenAddress} ~ '^0x[a-fA-F0-9]{40}$'`,
    ),
    check(
      "crypto_payment_intents_receiving_address",
      sql`${table.receivingAddress} ~ '^0x[a-fA-F0-9]{40}$'`,
    ),
    check("crypto_payment_intents_usd_positive", sql`${table.amountUsdMinor} > 0`),
    check("crypto_payment_intents_token_positive", sql`${table.amountTokenAtomic} > 0`),
    check(
      "crypto_payment_intents_conversion",
      sql`${table.amountTokenAtomic} = ${table.amountUsdMinor} * 10000`,
    ),
    check(
      "crypto_payment_intents_confirmations_positive",
      sql`${table.requiredConfirmations} between 1 and 64`,
    ),
    index("crypto_payment_intents_pending_idx").on(table.expiresAt, table.createdAt),
    index("crypto_payment_intents_merchant_created_idx").on(
      table.merchantId,
      table.createdAt,
      table.id,
    ),
  ],
);

export const cryptoTransferEvidence = pgTable(
  "crypto_transfer_evidence",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    intentId: uuid("intent_id")
      .notNull()
      .references(() => cryptoPaymentIntents.id, { onDelete: "restrict" }),
    checkoutSessionId: uuid("checkout_session_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    merchantId: uuid("merchant_id").notNull(),
    chainInstanceId: text("chain_instance_id").notNull(),
    txHash: text("tx_hash").notNull(),
    logIndex: bigint("log_index", { mode: "number" }).notNull(),
    blockNumber: bigint("block_number", { mode: "bigint" }).notNull(),
    blockHash: text("block_hash").notNull(),
    fromAddress: text("from_address").notNull(),
    toAddress: text("to_address").notNull(),
    tokenAddress: text("token_address").notNull(),
    amountTokenAtomic: bigint("amount_token_atomic", { mode: "bigint" }).notNull(),
    confirmationState: cryptoConfirmationState("confirmation_state").notNull().default("observed"),
    confirmationsObserved: bigint("confirmations_observed", { mode: "number" })
      .notNull()
      .default(0),
    matchedExpectedAmount: boolean("matched_expected_amount").notNull().default(false),
    diagnosticCode: text("diagnostic_code"),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("crypto_transfer_evidence_event_unique").on(
      table.chainInstanceId,
      table.txHash,
      table.logIndex,
    ),
    foreignKey({
      columns: [table.checkoutSessionId, table.paymentId, table.merchantId],
      foreignColumns: [
        checkoutSessions.id,
        checkoutSessions.paymentId,
        checkoutSessions.merchantId,
      ],
      name: "crypto_transfer_evidence_checkout_payment_merchant_fk",
    }).onDelete("restrict"),
    check("crypto_transfer_evidence_tx_hash", sql`${table.txHash} ~ '^0x[a-fA-F0-9]{64}$'`),
    check("crypto_transfer_evidence_block_hash", sql`${table.blockHash} ~ '^0x[a-fA-F0-9]{64}$'`),
    check(
      "crypto_transfer_evidence_from_address",
      sql`${table.fromAddress} ~ '^0x[a-fA-F0-9]{40}$'`,
    ),
    check("crypto_transfer_evidence_to_address", sql`${table.toAddress} ~ '^0x[a-fA-F0-9]{40}$'`),
    check(
      "crypto_transfer_evidence_token_address",
      sql`${table.tokenAddress} ~ '^0x[a-fA-F0-9]{40}$'`,
    ),
    check("crypto_transfer_evidence_amount_positive", sql`${table.amountTokenAtomic} > 0`),
    check("crypto_transfer_evidence_log_index_nonneg", sql`${table.logIndex} >= 0`),
    check("crypto_transfer_evidence_block_positive", sql`${table.blockNumber} >= 0`),
    check(
      "crypto_transfer_evidence_confirmations_nonneg",
      sql`${table.confirmationsObserved} >= 0`,
    ),
    check(
      "crypto_transfer_evidence_diagnostic_bounded",
      sql`${table.diagnosticCode} is null or length(${table.diagnosticCode}) between 1 and 80`,
    ),
    index("crypto_transfer_evidence_pending_idx").on(
      table.confirmationState,
      table.updatedAt,
      table.id,
    ),
    index("crypto_transfer_evidence_payment_idx").on(table.paymentId, table.observedAt),
  ],
);

export const cryptoSubmissionIntents = pgTable(
  "crypto_submission_intents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paymentIntentId: uuid("payment_intent_id")
      .notNull()
      .references(() => cryptoPaymentIntents.id, { onDelete: "restrict" }),
    idempotencyKey: text("idempotency_key").notNull(),
    state: cryptoSubmissionState("state").notNull().default("intent_recorded"),
    fromAddress: text("from_address").notNull(),
    toAddress: text("to_address").notNull(),
    amountTokenAtomic: bigint("amount_token_atomic", { mode: "bigint" }).notNull(),
    txHash: text("tx_hash"),
    nonce: bigint("nonce", { mode: "number" }),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("crypto_submission_intents_idempotency_unique").on(
      table.paymentIntentId,
      table.idempotencyKey,
    ),
    check(
      "crypto_submission_intents_idempotency_valid",
      sql`${table.idempotencyKey} ~ '^[A-Za-z0-9._~-]{16,128}$'`,
    ),
    check(
      "crypto_submission_intents_from_address",
      sql`${table.fromAddress} ~ '^0x[a-fA-F0-9]{40}$'`,
    ),
    check("crypto_submission_intents_to_address", sql`${table.toAddress} ~ '^0x[a-fA-F0-9]{40}$'`),
    check("crypto_submission_intents_amount_positive", sql`${table.amountTokenAtomic} > 0`),
    check(
      "crypto_submission_intents_tx_hash",
      sql`${table.txHash} is null or ${table.txHash} ~ '^0x[a-fA-F0-9]{64}$'`,
    ),
    check(
      "crypto_submission_intents_failure_bounded",
      sql`${table.failureReason} is null or length(${table.failureReason}) between 1 and 120`,
    ),
    index("crypto_submission_intents_state_updated_idx").on(table.state, table.updatedAt),
  ],
);

export const financialInsightSnapshots = pgTable(
  "financial_insight_snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: uuid("merchant_id")
      .notNull()
      .references(() => merchants.id, { onDelete: "cascade" }),
    currency: text("currency").notNull().default("USD"),
    periodKey: text("period_key").notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    contextFingerprint: text("context_fingerprint").notNull(),
    contextSchemaVersion: text("context_schema_version").notNull(),
    promptTemplateVersion: text("prompt_template_version").notNull(),
    providerMode: insightsProviderMode("provider_mode").notNull(),
    model: text("model"),
    cacheKey: text("cache_key").notNull(),
    status: insightsSnapshotStatus("status").notNull().default("pending"),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>(),
    failureCode: text("failure_code"),
    sourceDataAt: timestamp("source_data_at", { withTimezone: true }).notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("financial_insight_snapshots_merchant_cache_key_unique").on(
      table.merchantId,
      table.cacheKey,
    ),
    index("financial_insight_snapshots_merchant_period_updated_idx").on(
      table.merchantId,
      table.periodKey,
      table.updatedAt,
    ),
    index("financial_insight_snapshots_status_updated_idx").on(table.status, table.updatedAt),
    index("financial_insight_snapshots_expires_idx").on(table.expiresAt),
    check("financial_insight_snapshots_currency_usd", sql`${table.currency} = 'USD'`),
    check(
      "financial_insight_snapshots_period_key_valid",
      sql`length(${table.periodKey}) between 1 and 64`,
    ),
    check(
      "financial_insight_snapshots_period_valid",
      sql`${table.periodEnd} > ${table.periodStart}`,
    ),
    check(
      "financial_insight_snapshots_fingerprint_valid",
      sql`${table.contextFingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check("financial_insight_snapshots_cache_key_valid", sql`${table.cacheKey} ~ '^[a-f0-9]{64}$'`),
    check(
      "financial_insight_snapshots_schema_version_valid",
      sql`length(${table.contextSchemaVersion}) between 1 and 32`,
    ),
    check(
      "financial_insight_snapshots_prompt_version_valid",
      sql`length(${table.promptTemplateVersion}) between 1 and 32`,
    ),
    check(
      "financial_insight_snapshots_model_valid",
      sql`${table.model} is null or length(btrim(${table.model})) between 1 and 120`,
    ),
    check(
      "financial_insight_snapshots_ready_payload",
      sql`${table.status} <> 'ready' or (${table.payloadJson} is not null and ${table.generatedAt} is not null)`,
    ),
    check(
      "financial_insight_snapshots_failure_bounded",
      sql`${table.failureCode} is null or length(${table.failureCode}) between 1 and 80`,
    ),
  ],
);

export const platformOperators = pgTable(
  "platform_operators",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    role: platformOperatorRole("role").notNull().default("operator"),
    status: platformOperatorStatus("status").notNull().default("active"),
    grantedBy: text("granted_by").notNull(),
    note: text("note"),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("platform_operators_status_updated_idx").on(table.status, table.updatedAt),
    check(
      "platform_operators_granted_by_valid",
      sql`length(btrim(${table.grantedBy})) between 1 and 120`,
    ),
    check(
      "platform_operators_note_bounded",
      sql`${table.note} is null or length(${table.note}) <= 250`,
    ),
    check(
      "platform_operators_revoked_consistency",
      sql`${table.status} <> 'revoked' or ${table.revokedAt} is not null`,
    ),
  ],
);

export const operationsInvestigations = pgTable(
  "operations_investigations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    requestedByUserId: uuid("requested_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    question: text("question").notNull(),
    status: operationsInvestigationStatus("status").notNull().default("queued"),
    terminationReason: text("termination_reason"),
    configuredProvider: insightsProviderMode("configured_provider").notNull(),
    authoritativeProvider: insightsProviderMode("authoritative_provider"),
    model: text("model"),
    isLlmGenerated: boolean("is_llm_generated").notNull().default(false),
    fallbackUsed: boolean("fallback_used").notNull().default(false),
    fallbackReason: text("fallback_reason"),
    budgetJson: jsonb("budget_json").$type<Record<string, unknown>>().notNull(),
    usageJson: jsonb("usage_json").$type<Record<string, unknown>>(),
    reportJson: jsonb("report_json").$type<Record<string, unknown>>(),
    evidenceJson: jsonb("evidence_json")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    traceJson: jsonb("trace_json")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    workerClaimToken: text("worker_claim_token"),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("operations_investigations_user_created_idx").on(
      table.requestedByUserId,
      table.createdAt,
    ),
    index("operations_investigations_status_updated_idx").on(table.status, table.updatedAt),
    index("operations_investigations_expires_idx").on(table.expiresAt),
    check(
      "operations_investigations_question_bounded",
      sql`length(btrim(${table.question})) between 3 and 1000`,
    ),
    check(
      "operations_investigations_termination_bounded",
      sql`${table.terminationReason} is null or length(${table.terminationReason}) between 1 and 80`,
    ),
    check(
      "operations_investigations_model_bounded",
      sql`${table.model} is null or length(btrim(${table.model})) between 1 and 120`,
    ),
    check(
      "operations_investigations_fallback_reason_bounded",
      sql`${table.fallbackReason} is null or length(${table.fallbackReason}) between 1 and 120`,
    ),
    check(
      "operations_investigations_claim_token_bounded",
      sql`${table.workerClaimToken} is null or length(${table.workerClaimToken}) between 8 and 128`,
    ),
    check("operations_investigations_expires_valid", sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);

export const operationsInvestigationEvents = pgTable(
  "operations_investigation_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    investigationId: uuid("investigation_id").references(() => operationsInvestigations.id, {
      onDelete: "cascade",
    }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    eventType: text("event_type").notNull(),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("operations_investigation_events_investigation_created_idx").on(
      table.investigationId,
      table.createdAt,
    ),
    index("operations_investigation_events_type_created_idx").on(table.eventType, table.createdAt),
    check(
      "operations_investigation_events_type_valid",
      sql`${table.eventType} ~ '^[a-z][a-z0-9_]{1,63}$'`,
    ),
  ],
);
