import { sql } from "drizzle-orm";
import {
  check,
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
