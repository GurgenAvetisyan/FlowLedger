CREATE TYPE "public"."payment_event_type" AS ENUM('created', 'status_changed');--> statement-breakpoint
CREATE TYPE "public"."payment_method" AS ENUM('card', 'bank_transfer', 'crypto');--> statement-breakpoint
CREATE TYPE "public"."payment_status" AS ENUM('pending', 'processing', 'succeeded', 'failed', 'expired');--> statement-breakpoint
CREATE TABLE "payment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"previous_status" "payment_status",
	"new_status" "payment_status" NOT NULL,
	"event_type" "payment_event_type" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_events_shape_valid" CHECK (("payment_events"."event_type" = 'created' and "payment_events"."previous_status" is null) or ("payment_events"."event_type" = 'status_changed' and "payment_events"."previous_status" is not null and "payment_events"."previous_status" <> "payment_events"."new_status"))
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"fee_minor" bigint DEFAULT 0 NOT NULL,
	"currency" text NOT NULL,
	"status" "payment_status" DEFAULT 'pending' NOT NULL,
	"payment_method" "payment_method" NOT NULL,
	"provider" text NOT NULL,
	"customer_name" text,
	"customer_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"succeeded_at" timestamp with time zone,
	CONSTRAINT "payments_reference_valid" CHECK ("payments"."reference" ~ '^pay_[A-Za-z0-9_]{8,56}$'),
	CONSTRAINT "payments_amount_positive" CHECK ("payments"."amount_minor" > 0),
	CONSTRAINT "payments_fee_nonnegative" CHECK ("payments"."fee_minor" >= 0),
	CONSTRAINT "payments_fee_not_above_amount" CHECK ("payments"."fee_minor" <= "payments"."amount_minor"),
	CONSTRAINT "payments_currency_valid" CHECK ("payments"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "payments_provider_valid" CHECK ("payments"."provider" ~ '^[a-z][a-z0-9_]{1,31}$'),
	CONSTRAINT "payments_customer_name_valid" CHECK ("payments"."customer_name" is null or length(btrim("payments"."customer_name")) between 1 and 120),
	CONSTRAINT "payments_customer_email_valid" CHECK ("payments"."customer_email" is null or ("payments"."customer_email" = lower(btrim("payments"."customer_email")) and length("payments"."customer_email") between 3 and 254)),
	CONSTRAINT "payments_succeeded_timestamp_consistent" CHECK (("payments"."status" = 'succeeded' and "payments"."succeeded_at" is not null) or ("payments"."status" <> 'succeeded' and "payments"."succeeded_at" is null))
);
--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_events_payment_created_id_idx" ON "payment_events" USING btree ("payment_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_reference_unique" ON "payments" USING btree ("reference");--> statement-breakpoint
CREATE INDEX "payments_merchant_created_id_idx" ON "payments" USING btree ("merchant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "payments_merchant_status_created_idx" ON "payments" USING btree ("merchant_id","status","created_at");--> statement-breakpoint
CREATE INDEX "payments_merchant_currency_succeeded_idx" ON "payments" USING btree ("merchant_id","currency","succeeded_at");--> statement-breakpoint
CREATE INDEX "payments_merchant_amount_id_idx" ON "payments" USING btree ("merchant_id","amount_minor","id");