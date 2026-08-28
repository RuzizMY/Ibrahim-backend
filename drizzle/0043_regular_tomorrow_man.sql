CREATE TYPE "ibrahim"."scan_kind" AS ENUM('container', 'filesystem', 'secrets', 'dependencies');--> statement-breakpoint
CREATE TYPE "ibrahim"."scan_severity" AS ENUM('critical', 'high', 'medium', 'low', 'none');--> statement-breakpoint
CREATE TABLE "ibrahim"."artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"release_id" uuid,
	"name" text NOT NULL,
	"storage_key" text NOT NULL,
	"content_type" text DEFAULT 'application/x-tar' NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."scan_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"job_id" text NOT NULL,
	"step_name" text NOT NULL,
	"kind" "ibrahim"."scan_kind" NOT NULL,
	"scanner" text NOT NULL,
	"target" text NOT NULL,
	"fail_on" "ibrahim"."scan_severity" DEFAULT 'none' NOT NULL,
	"critical" integer DEFAULT 0 NOT NULL,
	"high" integer DEFAULT 0 NOT NULL,
	"medium" integer DEFAULT 0 NOT NULL,
	"low" integer DEFAULT 0 NOT NULL,
	"unknown" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."releases" ADD COLUMN "scan_summary" jsonb;--> statement-breakpoint
ALTER TABLE "ibrahim"."releases" ADD COLUMN "signature" jsonb;--> statement-breakpoint
CREATE INDEX "artifacts_run_idx" ON "ibrahim"."artifacts" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "artifacts_release_idx" ON "ibrahim"."artifacts" USING btree ("release_id");--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_storage_key_idx" ON "ibrahim"."artifacts" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "scan_runs_run_idx" ON "ibrahim"."scan_runs" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "scan_runs_project_created_idx" ON "ibrahim"."scan_runs" USING btree ("project_id","created_at");