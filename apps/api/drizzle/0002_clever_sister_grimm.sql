CREATE TYPE "public"."checkout_session_status" AS ENUM('pending', 'expired');--> statement-breakpoint
CREATE TYPE "public"."payment_link_status" AS ENUM('active', 'deactivated');--> statement-breakpoint
ALTER TYPE "public"."payment_method" ADD VALUE 'unselected';--> statement-breakpoint
CREATE TABLE "checkout_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_link_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"public_token" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_fingerprint" text NOT NULL,
	"status" "checkout_session_status" DEFAULT 'pending' NOT NULL,
	"customer_email" text,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkout_sessions_public_token_valid" CHECK ("checkout_sessions"."public_token" ~ '^[A-Za-z0-9_-]{32}$'),
	CONSTRAINT "checkout_sessions_idempotency_key_valid" CHECK ("checkout_sessions"."idempotency_key" ~ '^[A-Za-z0-9._~-]{16,128}$'),
	CONSTRAINT "checkout_sessions_fingerprint_valid" CHECK ("checkout_sessions"."request_fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "checkout_sessions_customer_email_valid" CHECK ("checkout_sessions"."customer_email" is null or ("checkout_sessions"."customer_email" = lower(btrim("checkout_sessions"."customer_email")) and length("checkout_sessions"."customer_email") between 3 and 254)),
	CONSTRAINT "checkout_sessions_amount_valid" CHECK ("checkout_sessions"."amount_minor" between 100 and 100000000),
	CONSTRAINT "checkout_sessions_currency_usd" CHECK ("checkout_sessions"."currency" = 'USD'),
	CONSTRAINT "checkout_sessions_expiration_valid" CHECK ("checkout_sessions"."expires_at" > "checkout_sessions"."created_at")
);
--> statement-breakpoint
CREATE TABLE "payment_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"public_token" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"status" "payment_link_status" DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deactivated_at" timestamp with time zone,
	CONSTRAINT "payment_links_reference_valid" CHECK ("payment_links"."reference" ~ '^plink_[a-f0-9]{24}$'),
	CONSTRAINT "payment_links_public_token_valid" CHECK ("payment_links"."public_token" ~ '^[A-Za-z0-9_-]{32}$'),
	CONSTRAINT "payment_links_title_valid" CHECK ("payment_links"."title" = btrim("payment_links"."title") and length("payment_links"."title") between 1 and 120),
	CONSTRAINT "payment_links_description_valid" CHECK ("payment_links"."description" is null or ("payment_links"."description" = btrim("payment_links"."description") and length("payment_links"."description") between 1 and 500)),
	CONSTRAINT "payment_links_amount_valid" CHECK ("payment_links"."amount_minor" between 100 and 100000000),
	CONSTRAINT "payment_links_currency_usd" CHECK ("payment_links"."currency" = 'USD'),
	CONSTRAINT "payment_links_expiration_valid" CHECK ("payment_links"."expires_at" is null or "payment_links"."expires_at" > "payment_links"."created_at"),
	CONSTRAINT "payment_links_deactivation_consistent" CHECK (("payment_links"."status" = 'active' and "payment_links"."deactivated_at" is null) or ("payment_links"."status" = 'deactivated' and "payment_links"."deactivated_at" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_links_id_merchant_amount_currency_unique" ON "payment_links" USING btree ("id","merchant_id","amount_minor","currency");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_id_merchant_amount_currency_unique" ON "payments" USING btree ("id","merchant_id","amount_minor","currency");--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD CONSTRAINT "checkout_sessions_link_snapshot_fk" FOREIGN KEY ("payment_link_id","merchant_id","amount_minor","currency") REFERENCES "public"."payment_links"("id","merchant_id","amount_minor","currency") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD CONSTRAINT "checkout_sessions_payment_snapshot_fk" FOREIGN KEY ("payment_id","merchant_id","amount_minor","currency") REFERENCES "public"."payments"("id","merchant_id","amount_minor","currency") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_links" ADD CONSTRAINT "payment_links_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_links" ADD CONSTRAINT "payment_links_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_sessions_payment_unique" ON "checkout_sessions" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_sessions_public_token_unique" ON "checkout_sessions" USING btree ("public_token");--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_sessions_link_idempotency_unique" ON "checkout_sessions" USING btree ("payment_link_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "checkout_sessions_link_created_id_idx" ON "checkout_sessions" USING btree ("payment_link_id","created_at","id");--> statement-breakpoint
CREATE INDEX "checkout_sessions_merchant_created_idx" ON "checkout_sessions" USING btree ("merchant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_links_reference_unique" ON "payment_links" USING btree ("reference");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_links_public_token_unique" ON "payment_links" USING btree ("public_token");--> statement-breakpoint
CREATE INDEX "payment_links_merchant_created_id_idx" ON "payment_links" USING btree ("merchant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "payment_links_merchant_status_created_idx" ON "payment_links" USING btree ("merchant_id","status","created_at");--> statement-breakpoint