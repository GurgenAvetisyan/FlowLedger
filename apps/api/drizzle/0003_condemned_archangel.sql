CREATE TYPE "public"."payment_fee_status" AS ENUM('known', 'pending', 'not_applicable');--> statement-breakpoint
CREATE TYPE "public"."provider_operation_status" AS ENUM('creating', 'created', 'failed', 'indeterminate', 'reconciliation_required', 'expired');--> statement-breakpoint
CREATE TYPE "public"."webhook_processing_outcome" AS ENUM('received', 'processed', 'ignored', 'quarantined', 'retryable_failure');--> statement-breakpoint
CREATE TABLE "payment_provider_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"checkout_session_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_idempotency_key" text NOT NULL,
	"request_fingerprint" text NOT NULL,
	"status" "provider_operation_status" DEFAULT 'creating' NOT NULL,
	"provider_session_id" text,
	"provider_payment_intent_id" text,
	"checkout_url" text,
	"provider_expires_at" timestamp with time zone,
	"first_attempt_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_provider_sessions_provider_valid" CHECK ("payment_provider_sessions"."provider" ~ '^[a-z][a-z0-9_]{1,31}$'),
	CONSTRAINT "payment_provider_sessions_idempotency_valid" CHECK (length("payment_provider_sessions"."provider_idempotency_key") between 16 and 255),
	CONSTRAINT "payment_provider_sessions_fingerprint_valid" CHECK ("payment_provider_sessions"."request_fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "payment_provider_sessions_created_shape" CHECK ("payment_provider_sessions"."status" <> 'created' or ("payment_provider_sessions"."provider_session_id" is not null and "payment_provider_sessions"."checkout_url" is not null and "payment_provider_sessions"."provider_expires_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"provider_object_id" text,
	"outcome" "webhook_processing_outcome" DEFAULT 'received' NOT NULL,
	"diagnostic_code" text,
	"attempt_count" bigint DEFAULT 1 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "webhook_events_provider_valid" CHECK ("webhook_events"."provider" ~ '^[a-z][a-z0-9_]{1,31}$'),
	CONSTRAINT "webhook_events_event_id_valid" CHECK (length("webhook_events"."provider_event_id") between 3 and 255),
	CONSTRAINT "webhook_events_type_valid" CHECK (length("webhook_events"."event_type") between 3 and 255),
	CONSTRAINT "webhook_events_attempt_positive" CHECK ("webhook_events"."attempt_count" > 0),
	CONSTRAINT "webhook_events_diagnostic_bounded" CHECK ("webhook_events"."diagnostic_code" is null or length("webhook_events"."diagnostic_code") between 1 and 80),
	CONSTRAINT "webhook_events_processed_consistent" CHECK (("webhook_events"."outcome" in ('processed', 'ignored', 'quarantined') and "webhook_events"."processed_at" is not null) or ("webhook_events"."outcome" in ('received', 'retryable_failure') and "webhook_events"."processed_at" is null))
);
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "fee_status" "payment_fee_status" DEFAULT 'known' NOT NULL;--> statement-breakpoint
UPDATE "payments" SET "fee_status" = 'not_applicable' WHERE "provider" in ('sandbox', 'sandbox_checkout');--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_sessions_id_payment_merchant_unique" ON "checkout_sessions" USING btree ("id","payment_id","merchant_id");--> statement-breakpoint
ALTER TABLE "payment_provider_sessions" ADD CONSTRAINT "payment_provider_sessions_checkout_payment_merchant_fk" FOREIGN KEY ("checkout_session_id","payment_id","merchant_id") REFERENCES "public"."checkout_sessions"("id","payment_id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_provider_sessions_checkout_unique" ON "payment_provider_sessions" USING btree ("checkout_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_provider_sessions_payment_unique" ON "payment_provider_sessions" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_provider_sessions_idempotency_unique" ON "payment_provider_sessions" USING btree ("provider","provider_idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_provider_sessions_provider_session_unique" ON "payment_provider_sessions" USING btree ("provider","provider_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_provider_sessions_payment_intent_unique" ON "payment_provider_sessions" USING btree ("provider","provider_payment_intent_id");--> statement-breakpoint
CREATE INDEX "payment_provider_sessions_merchant_created_idx" ON "payment_provider_sessions" USING btree ("merchant_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_provider_sessions_status_updated_idx" ON "payment_provider_sessions" USING btree ("status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_events_provider_event_unique" ON "webhook_events" USING btree ("provider","provider_event_id");--> statement-breakpoint
CREATE INDEX "webhook_events_outcome_last_attempt_idx" ON "webhook_events" USING btree ("outcome","last_attempt_at");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_fee_status_consistent" CHECK ("payments"."fee_status" <> 'pending' or "payments"."fee_minor" = 0);