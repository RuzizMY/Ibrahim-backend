CREATE TYPE "ibrahim"."release_status" AS ENUM('available', 'revoked');--> statement-breakpoint
CREATE TABLE "ibrahim"."releases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"version" text NOT NULL,
	"commit_sha" text NOT NULL,
	"branch" text,
	"repo" text NOT NULL,
	"image_ref" text,
	"image_digest" text,
	"artifact_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"test_summary" jsonb,
	"status" "ibrahim"."release_status" DEFAULT 'available' NOT NULL,
	"notes" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."test_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"job_id" text NOT NULL,
	"step_name" text NOT NULL,
	"format" text DEFAULT 'junit' NOT NULL,
	"report_path" text NOT NULL,
	"suites" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"passed" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"failures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."deployments" ADD COLUMN "release_id" uuid;--> statement-breakpoint
ALTER TABLE "ibrahim"."projects" ADD COLUMN "last_release_number" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "releases_project_created_idx" ON "ibrahim"."releases" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "releases_ws_created_idx" ON "ibrahim"."releases" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "releases_project_number_idx" ON "ibrahim"."releases" USING btree ("project_id","number");--> statement-breakpoint
CREATE INDEX "releases_run_idx" ON "ibrahim"."releases" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "test_runs_run_idx" ON "ibrahim"."test_runs" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "test_runs_project_created_idx" ON "ibrahim"."test_runs" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "deployments_release_idx" ON "ibrahim"."deployments" USING btree ("release_id");