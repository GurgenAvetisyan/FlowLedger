CREATE TYPE "public"."operations_investigation_status" AS ENUM('queued', 'running', 'completed', 'completed_with_fallback', 'inconclusive', 'failed', 'cancelled', 'timed_out');--> statement-breakpoint
CREATE TYPE "public"."platform_operator_role" AS ENUM('operator');--> statement-breakpoint
CREATE TYPE "public"."platform_operator_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TABLE "operations_investigation_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"investigation_id" uuid,
	"actor_user_id" uuid,
	"event_type" text NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operations_investigation_events_type_valid" CHECK ("operations_investigation_events"."event_type" ~ '^[a-z][a-z0-9_]{1,63}$')
);
--> statement-breakpoint
CREATE TABLE "operations_investigations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requested_by_user_id" uuid NOT NULL,
	"question" text NOT NULL,
	"status" "operations_investigation_status" DEFAULT 'queued' NOT NULL,
	"termination_reason" text,
	"configured_provider" "insights_provider_mode" NOT NULL,
	"authoritative_provider" "insights_provider_mode",
	"model" text,
	"is_llm_generated" boolean DEFAULT false NOT NULL,
	"fallback_used" boolean DEFAULT false NOT NULL,
	"fallback_reason" text,
	"budget_json" jsonb NOT NULL,
	"usage_json" jsonb,
	"report_json" jsonb,
	"evidence_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"trace_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"worker_claim_token" text,
	"cancel_requested_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operations_investigations_question_bounded" CHECK (length(btrim("operations_investigations"."question")) between 3 and 1000),
	CONSTRAINT "operations_investigations_termination_bounded" CHECK ("operations_investigations"."termination_reason" is null or length("operations_investigations"."termination_reason") between 1 and 80),
	CONSTRAINT "operations_investigations_model_bounded" CHECK ("operations_investigations"."model" is null or length(btrim("operations_investigations"."model")) between 1 and 120),
	CONSTRAINT "operations_investigations_fallback_reason_bounded" CHECK ("operations_investigations"."fallback_reason" is null or length("operations_investigations"."fallback_reason") between 1 and 120),
	CONSTRAINT "operations_investigations_claim_token_bounded" CHECK ("operations_investigations"."worker_claim_token" is null or length("operations_investigations"."worker_claim_token") between 8 and 128),
	CONSTRAINT "operations_investigations_expires_valid" CHECK ("operations_investigations"."expires_at" > "operations_investigations"."created_at")
);
--> statement-breakpoint
CREATE TABLE "platform_operators" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"role" "platform_operator_role" DEFAULT 'operator' NOT NULL,
	"status" "platform_operator_status" DEFAULT 'active' NOT NULL,
	"granted_by" text NOT NULL,
	"note" text,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_operators_granted_by_valid" CHECK (length(btrim("platform_operators"."granted_by")) between 1 and 120),
	CONSTRAINT "platform_operators_note_bounded" CHECK ("platform_operators"."note" is null or length("platform_operators"."note") <= 250),
	CONSTRAINT "platform_operators_revoked_consistency" CHECK ("platform_operators"."status" <> 'revoked' or "platform_operators"."revoked_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "operations_investigation_events" ADD CONSTRAINT "operations_investigation_events_investigation_id_operations_investigations_id_fk" FOREIGN KEY ("investigation_id") REFERENCES "public"."operations_investigations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations_investigation_events" ADD CONSTRAINT "operations_investigation_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations_investigations" ADD CONSTRAINT "operations_investigations_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_operators" ADD CONSTRAINT "platform_operators_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "operations_investigation_events_investigation_created_idx" ON "operations_investigation_events" USING btree ("investigation_id","created_at");--> statement-breakpoint
CREATE INDEX "operations_investigation_events_type_created_idx" ON "operations_investigation_events" USING btree ("event_type","created_at");--> statement-breakpoint
CREATE INDEX "operations_investigations_user_created_idx" ON "operations_investigations" USING btree ("requested_by_user_id","created_at");--> statement-breakpoint
CREATE INDEX "operations_investigations_status_updated_idx" ON "operations_investigations" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "operations_investigations_expires_idx" ON "operations_investigations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "platform_operators_status_updated_idx" ON "platform_operators" USING btree ("status","updated_at");