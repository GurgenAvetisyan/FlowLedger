import { sql } from "drizzle-orm";
import {
  check,
  bigint,
  foreignKey,
  index,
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
  ],
);
