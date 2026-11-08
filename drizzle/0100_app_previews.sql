-- docs/CI_GAPS.md B6 — one preview environment per open pull request. One new table, nothing
-- existing touched.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."app_previews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"pr_number" integer NOT NULL,
	"pr_url" text,
	"branch" text,
	"sha" text,
	"run_id" uuid,
	"run_number" integer,
	"release_id" uuid,
	"target_id" uuid,
	"target_type" text,
	"status" text DEFAULT 'deploying' NOT NULL,
	"url" text,
	"workload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"expires_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"removed_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_previews_app_pr_idx" ON "ibrahim"."app_previews" USING btree ("app_id","pr_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_previews_project_pr_idx" ON "ibrahim"."app_previews" USING btree ("project_id","pr_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_previews_status_expires_idx" ON "ibrahim"."app_previews" USING btree ("status","expires_at");
