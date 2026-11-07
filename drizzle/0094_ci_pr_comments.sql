-- docs/CI.md — PR summaries: per-pipeline options (absent row = PR comments ON)
-- and the one comment kept per pull request. Two new tables, nothing existing touched.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."ci_project_settings" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pr_comments" boolean DEFAULT true NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ci_project_settings_ws_idx" ON "ibrahim"."ci_project_settings" USING btree ("workspace_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."ci_pr_comments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"pr_number" integer NOT NULL,
	"pr_url" text,
	"comment_id" text,
	"comment_url" text,
	"last_run_id" uuid NOT NULL,
	"last_run_number" integer NOT NULL,
	"last_sha" text,
	"status" text NOT NULL,
	"error_kind" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ci_pr_comments_project_pr_idx" ON "ibrahim"."ci_pr_comments" USING btree ("project_id","pr_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ci_pr_comments_ws_updated_idx" ON "ibrahim"."ci_pr_comments" USING btree ("workspace_id","updated_at");
