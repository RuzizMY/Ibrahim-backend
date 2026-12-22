-- Cloud recommendation lifecycle: a reviewed proposal is not automatically a
-- completed saving. Keep scheduling, implementation and bill verification as
-- separate auditable facts.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "ibrahim"."cloud_recommendation_states"
  ADD COLUMN IF NOT EXISTS "scheduled_for" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "implemented_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "estimated_monthly_saving" double precision,
  ADD COLUMN IF NOT EXISTS "realized_monthly_saving" double precision,
  ADD COLUMN IF NOT EXISTS "saving_currency" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_rec_states_ws_schedule_idx"
  ON "ibrahim"."cloud_recommendation_states" USING btree ("workspace_id", "scheduled_for");
