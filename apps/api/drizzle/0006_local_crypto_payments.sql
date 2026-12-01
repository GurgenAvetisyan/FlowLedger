CREATE TYPE "public"."crypto_confirmation_state" AS ENUM('observed', 'confirming', 'confirmed', 'orphaned', 'mismatched', 'investigation_required');--> statement-breakpoint
CREATE TYPE "public"."crypto_submission_state" AS ENUM('intent_recorded', 'broadcast', 'mined', 'failed', 'ambiguous');--> statement-breakpoint
CREATE TABLE "crypto_chain_deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" bigint NOT NULL,
	"chain_instance_id" text NOT NULL,
	"token_address" text NOT NULL,
	"token_symbol" text DEFAULT 'mUSDC' NOT NULL,
	"token_decimals" bigint DEFAULT 6 NOT NULL,
	"token_name" text DEFAULT 'FlowLedger Test USD' NOT NULL,
	"deployer_address" text NOT NULL,
	"deployment_tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crypto_chain_deployments_chain_local" CHECK ("crypto_chain_deployments"."chain_id" = 31337),
	CONSTRAINT "crypto_chain_deployments_instance_valid" CHECK ("crypto_chain_deployments"."chain_instance_id" ~ '^flchain_[A-Za-z0-9_-]{8,120}$'),
	CONSTRAINT "crypto_chain_deployments_token_address" CHECK ("crypto_chain_deployments"."token_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_chain_deployments_deployer_address" CHECK ("crypto_chain_deployments"."deployer_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_chain_deployments_decimals_six" CHECK ("crypto_chain_deployments"."token_decimals" = 6),
	CONSTRAINT "crypto_chain_deployments_symbol_musdc" CHECK ("crypto_chain_deployments"."token_symbol" = 'mUSDC')
);
--> statement-breakpoint
CREATE TABLE "crypto_payment_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_session_id" text NOT NULL,
	"checkout_session_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"chain_deployment_id" uuid NOT NULL,
	"chain_id" bigint NOT NULL,
	"chain_instance_id" text NOT NULL,
	"token_address" text NOT NULL,
	"receiving_address" text NOT NULL,
	"amount_usd_minor" bigint NOT NULL,
	"amount_token_atomic" bigint NOT NULL,
	"required_confirmations" bigint DEFAULT 3 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crypto_payment_intents_session_id" CHECK ("crypto_payment_intents"."provider_session_id" ~ '^cs_crypto_[A-Za-z0-9_-]+$'),
	CONSTRAINT "crypto_payment_intents_chain_local" CHECK ("crypto_payment_intents"."chain_id" = 31337),
	CONSTRAINT "crypto_payment_intents_token_address" CHECK ("crypto_payment_intents"."token_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_payment_intents_receiving_address" CHECK ("crypto_payment_intents"."receiving_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_payment_intents_usd_positive" CHECK ("crypto_payment_intents"."amount_usd_minor" > 0),
	CONSTRAINT "crypto_payment_intents_token_positive" CHECK ("crypto_payment_intents"."amount_token_atomic" > 0),
	CONSTRAINT "crypto_payment_intents_conversion" CHECK ("crypto_payment_intents"."amount_token_atomic" = "crypto_payment_intents"."amount_usd_minor" * 10000),
	CONSTRAINT "crypto_payment_intents_confirmations_positive" CHECK ("crypto_payment_intents"."required_confirmations" between 1 and 64)
);
--> statement-breakpoint
CREATE TABLE "crypto_transfer_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"intent_id" uuid NOT NULL,
	"checkout_session_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"chain_instance_id" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" bigint NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"token_address" text NOT NULL,
	"amount_token_atomic" bigint NOT NULL,
	"confirmation_state" "crypto_confirmation_state" DEFAULT 'observed' NOT NULL,
	"confirmations_observed" bigint DEFAULT 0 NOT NULL,
	"matched_expected_amount" boolean DEFAULT false NOT NULL,
	"diagnostic_code" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crypto_transfer_evidence_tx_hash" CHECK ("crypto_transfer_evidence"."tx_hash" ~ '^0x[a-fA-F0-9]{64}$'),
	CONSTRAINT "crypto_transfer_evidence_block_hash" CHECK ("crypto_transfer_evidence"."block_hash" ~ '^0x[a-fA-F0-9]{64}$'),
	CONSTRAINT "crypto_transfer_evidence_from_address" CHECK ("crypto_transfer_evidence"."from_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_transfer_evidence_to_address" CHECK ("crypto_transfer_evidence"."to_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_transfer_evidence_token_address" CHECK ("crypto_transfer_evidence"."token_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_transfer_evidence_amount_positive" CHECK ("crypto_transfer_evidence"."amount_token_atomic" > 0),
	CONSTRAINT "crypto_transfer_evidence_log_index_nonneg" CHECK ("crypto_transfer_evidence"."log_index" >= 0),
	CONSTRAINT "crypto_transfer_evidence_block_positive" CHECK ("crypto_transfer_evidence"."block_number" >= 0),
	CONSTRAINT "crypto_transfer_evidence_confirmations_nonneg" CHECK ("crypto_transfer_evidence"."confirmations_observed" >= 0),
	CONSTRAINT "crypto_transfer_evidence_diagnostic_bounded" CHECK ("crypto_transfer_evidence"."diagnostic_code" is null or length("crypto_transfer_evidence"."diagnostic_code") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "crypto_submission_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_intent_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"state" "crypto_submission_state" DEFAULT 'intent_recorded' NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"amount_token_atomic" bigint NOT NULL,
	"tx_hash" text,
	"nonce" bigint,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crypto_submission_intents_idempotency_valid" CHECK ("crypto_submission_intents"."idempotency_key" ~ '^[A-Za-z0-9._~-]{16,128}$'),
	CONSTRAINT "crypto_submission_intents_from_address" CHECK ("crypto_submission_intents"."from_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_submission_intents_to_address" CHECK ("crypto_submission_intents"."to_address" ~ '^0x[a-fA-F0-9]{40}$'),
	CONSTRAINT "crypto_submission_intents_amount_positive" CHECK ("crypto_submission_intents"."amount_token_atomic" > 0),
	CONSTRAINT "crypto_submission_intents_tx_hash" CHECK ("crypto_submission_intents"."tx_hash" is null or "crypto_submission_intents"."tx_hash" ~ '^0x[a-fA-F0-9]{64}$'),
	CONSTRAINT "crypto_submission_intents_failure_bounded" CHECK ("crypto_submission_intents"."failure_reason" is null or length("crypto_submission_intents"."failure_reason") between 1 and 120)
);
--> statement-breakpoint
ALTER TABLE "crypto_payment_intents" ADD CONSTRAINT "crypto_payment_intents_chain_deployment_id_crypto_chain_deployments_id_fk" FOREIGN KEY ("chain_deployment_id") REFERENCES "public"."crypto_chain_deployments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crypto_payment_intents" ADD CONSTRAINT "crypto_payment_intents_checkout_payment_merchant_fk" FOREIGN KEY ("checkout_session_id","payment_id","merchant_id") REFERENCES "public"."checkout_sessions"("id","payment_id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crypto_transfer_evidence" ADD CONSTRAINT "crypto_transfer_evidence_intent_id_crypto_payment_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."crypto_payment_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crypto_transfer_evidence" ADD CONSTRAINT "crypto_transfer_evidence_checkout_payment_merchant_fk" FOREIGN KEY ("checkout_session_id","payment_id","merchant_id") REFERENCES "public"."checkout_sessions"("id","payment_id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crypto_submission_intents" ADD CONSTRAINT "crypto_submission_intents_payment_intent_id_crypto_payment_intents_id_fk" FOREIGN KEY ("payment_intent_id") REFERENCES "public"."crypto_payment_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_chain_deployments_instance_unique" ON "crypto_chain_deployments" USING btree ("chain_instance_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_chain_deployments_chain_token_unique" ON "crypto_chain_deployments" USING btree ("chain_id","chain_instance_id","token_address");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_payment_intents_session_unique" ON "crypto_payment_intents" USING btree ("provider_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_payment_intents_checkout_unique" ON "crypto_payment_intents" USING btree ("checkout_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_payment_intents_payment_unique" ON "crypto_payment_intents" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_payment_intents_receiving_unique" ON "crypto_payment_intents" USING btree ("chain_instance_id","receiving_address");--> statement-breakpoint
CREATE INDEX "crypto_payment_intents_pending_idx" ON "crypto_payment_intents" USING btree ("expires_at","created_at");--> statement-breakpoint
CREATE INDEX "crypto_payment_intents_merchant_created_idx" ON "crypto_payment_intents" USING btree ("merchant_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_transfer_evidence_event_unique" ON "crypto_transfer_evidence" USING btree ("chain_instance_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "crypto_transfer_evidence_pending_idx" ON "crypto_transfer_evidence" USING btree ("confirmation_state","updated_at","id");--> statement-breakpoint
CREATE INDEX "crypto_transfer_evidence_payment_idx" ON "crypto_transfer_evidence" USING btree ("payment_id","observed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_submission_intents_idempotency_unique" ON "crypto_submission_intents" USING btree ("payment_intent_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "crypto_submission_intents_state_updated_idx" ON "crypto_submission_intents" USING btree ("state","updated_at");
