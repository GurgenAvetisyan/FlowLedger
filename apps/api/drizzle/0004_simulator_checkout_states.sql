CREATE TABLE "simulator_checkout_states" (
	"provider_session_id" text PRIMARY KEY NOT NULL,
	"checkout_session_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"checkout_state" text NOT NULL,
	"payment_state" text NOT NULL,
	"payment_intent_id" text,
	"fee_minor" bigint DEFAULT 0 NOT NULL,
	"fee_known" boolean DEFAULT false NOT NULL,
	"confirmed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "simulator_checkout_states_session_id" CHECK ("simulator_checkout_states"."provider_session_id" ~ '^cs_sim_[A-Za-z0-9_-]+$'),
	CONSTRAINT "simulator_checkout_states_amount_positive" CHECK ("simulator_checkout_states"."amount_minor" > 0),
	CONSTRAINT "simulator_checkout_states_fee_nonnegative" CHECK ("simulator_checkout_states"."fee_minor" >= 0),
	CONSTRAINT "simulator_checkout_states_currency_usd" CHECK ("simulator_checkout_states"."currency" = 'USD'),
	CONSTRAINT "simulator_checkout_states_checkout_state" CHECK ("simulator_checkout_states"."checkout_state" in ('open', 'complete', 'expired')),
	CONSTRAINT "simulator_checkout_states_payment_state" CHECK ("simulator_checkout_states"."payment_state" in ('unpaid', 'paid', 'no_payment_required'))
);
--> statement-breakpoint
ALTER TABLE "simulator_checkout_states" ADD CONSTRAINT "simulator_checkout_states_checkout_session_id_checkout_sessions_id_fk" FOREIGN KEY ("checkout_session_id") REFERENCES "public"."checkout_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "simulator_checkout_states_checkout_unique" ON "simulator_checkout_states" USING btree ("checkout_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "simulator_checkout_states_payment_unique" ON "simulator_checkout_states" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "simulator_checkout_states_merchant_idx" ON "simulator_checkout_states" USING btree ("merchant_id","created_at");
