CREATE TYPE "public"."insights_provider_mode" AS ENUM('rules', 'ollama', 'openai_compatible');--> statement-breakpoint
CREATE TYPE "public"."insights_snapshot_status" AS ENUM('pending', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "financial_insight_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" uuid NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"period_key" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"context_fingerprint" text NOT NULL,
	"context_schema_version" text NOT NULL,
	"prompt_template_version" text NOT NULL,
	"provider_mode" "insights_provider_mode" NOT NULL,
	"model" text,
	"cache_key" text NOT NULL,
	"status" "insights_snapshot_status" DEFAULT 'pending' NOT NULL,
	"payload_json" jsonb,
	"failure_code" text,
	"source_data_at" timestamp with time zone NOT NULL,
	"generated_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "financial_insight_snapshots_currency_usd" CHECK ("financial_insight_snapshots"."currency" = 'USD'),
	CONSTRAINT "financial_insight_snapshots_period_key_valid" CHECK (length("financial_insight_snapshots"."period_key") between 1 and 64),
	CONSTRAINT "financial_insight_snapshots_period_valid" CHECK ("financial_insight_snapshots"."period_end" > "financial_insight_snapshots"."period_start"),
	CONSTRAINT "financial_insight_snapshots_fingerprint_valid" CHECK ("financial_insight_snapshots"."context_fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "financial_insight_snapshots_cache_key_valid" CHECK ("financial_insight_snapshots"."cache_key" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "financial_insight_snapshots_schema_version_valid" CHECK (length("financial_insight_snapshots"."context_schema_version") between 1 and 32),
	CONSTRAINT "financial_insight_snapshots_prompt_version_valid" CHECK (length("financial_insight_snapshots"."prompt_template_version") between 1 and 32),
	CONSTRAINT "financial_insight_snapshots_model_valid" CHECK ("financial_insight_snapshots"."model" is null or length(btrim("financial_insight_snapshots"."model")) between 1 and 120),
	CONSTRAINT "financial_insight_snapshots_ready_payload" CHECK ("financial_insight_snapshots"."status" <> 'ready' or ("financial_insight_snapshots"."payload_json" is not null and "financial_insight_snapshots"."generated_at" is not null)),
	CONSTRAINT "financial_insight_snapshots_failure_bounded" CHECK ("financial_insight_snapshots"."failure_code" is null or length("financial_insight_snapshots"."failure_code") between 1 and 80)
);
--> statement-breakpoint
ALTER TABLE "financial_insight_snapshots" ADD CONSTRAINT "financial_insight_snapshots_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "financial_insight_snapshots_merchant_cache_key_unique" ON "financial_insight_snapshots" USING btree ("merchant_id","cache_key");--> statement-breakpoint
CREATE INDEX "financial_insight_snapshots_merchant_period_updated_idx" ON "financial_insight_snapshots" USING btree ("merchant_id","period_key","updated_at");--> statement-breakpoint
CREATE INDEX "financial_insight_snapshots_status_updated_idx" ON "financial_insight_snapshots" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "financial_insight_snapshots_expires_idx" ON "financial_insight_snapshots" USING btree ("expires_at");