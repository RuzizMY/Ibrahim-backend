-- docs/CI_GAPS.md G10 — pre-taken dual-control approval for a pipeline job that runs on a Fleet
-- Agent host, pinned to a hash of the job. One new table, nothing existing touched.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."pipeline_placement_approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"job_id" text NOT NULL,
	"job_hash" text NOT NULL,
	"approved_by" uuid NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pipeline_placement_approvals_project_job_idx" ON "ibrahim"."pipeline_placement_approvals" USING btree ("project_id","job_id");
