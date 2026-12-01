CREATE INDEX "checkout_sessions_status_expires_idx" ON "checkout_sessions" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "payments_status_fee_updated_idx" ON "payments" USING btree ("status","fee_status","updated_at");
