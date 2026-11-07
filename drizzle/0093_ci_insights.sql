-- docs/CI.md — CI health. Three new tables, nothing existing touched: the
-- insights themselves are computed on read from pipeline_runs + test_runs.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."ci_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"cost_per_minute" double precision DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"auto_retry_enabled" boolean DEFAULT false NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."ci_job_policies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"job_id" text NOT NULL,
	"auto_retry" boolean DEFAULT false NOT NULL,
	"max_retries" integer DEFAULT 1 NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ci_job_policies_project_job_idx" ON "ibrahim"."ci_job_policies" USING btree ("project_id","job_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ci_job_policies_ws_idx" ON "ibrahim"."ci_job_policies" USING btree ("workspace_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."ci_auto_retries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"from_run_id" uuid NOT NULL,
	"to_run_id" uuid NOT NULL,
	"commit_sha" text NOT NULL,
	"job_ids" text[] DEFAULT '{}' NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ci_auto_retries_project_sha_idx" ON "ibrahim"."ci_auto_retries" USING btree ("project_id","commit_sha");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ci_auto_retries_from_idx" ON "ibrahim"."ci_auto_retries" USING btree ("from_run_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ci_auto_retries_to_idx" ON "ibrahim"."ci_auto_retries" USING btree ("to_run_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ci_auto_retries_ws_created_idx" ON "ibrahim"."ci_auto_retries" USING btree ("workspace_id","created_at");
