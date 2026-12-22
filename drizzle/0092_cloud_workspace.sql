-- docs/CLOUD.md — saved Cloud views and the review state of a recommendation.
-- Two new tables, nothing existing touched. States are plain text (validated by
-- the route) rather than enums, so a new state is not a migration.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."cloud_saved_views" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tab" text DEFAULT 'overview' NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"shared" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_saved_views_ws_idx" ON "ibrahim"."cloud_saved_views" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_saved_views_ws_name_idx" ON "ibrahim"."cloud_saved_views" USING btree ("workspace_id","name");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."cloud_recommendation_states" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"account_id" uuid,
	"resource_id" text,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"assignee_id" uuid,
	"note" text DEFAULT '' NOT NULL,
	"snoozed_until" timestamp with time zone,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_rec_states_ws_fp_idx" ON "ibrahim"."cloud_recommendation_states" USING btree ("workspace_id","fingerprint");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_rec_states_ws_state_idx" ON "ibrahim"."cloud_recommendation_states" USING btree ("workspace_id","state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_rec_states_assignee_idx" ON "ibrahim"."cloud_recommendation_states" USING btree ("assignee_id");
