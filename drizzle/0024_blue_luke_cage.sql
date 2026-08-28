CREATE TYPE "ibrahim"."workflow_backfill_status" AS ENUM('running', 'done', 'canceled');--> statement-breakpoint
ALTER TYPE "ibrahim"."workflow_run_trigger" ADD VALUE 'backfill';--> statement-breakpoint
ALTER TYPE "ibrahim"."workflow_run_trigger" ADD VALUE 'workflow';--> statement-breakpoint
ALTER TYPE "ibrahim"."workflow_run_trigger" ADD VALUE 'subworkflow';--> statement-breakpoint
CREATE TABLE "ibrahim"."workflow_backfills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"status" "ibrahim"."workflow_backfill_status" DEFAULT 'running' NOT NULL,
	"from_ts" timestamp with time zone NOT NULL,
	"to_ts" timestamp with time zone NOT NULL,
	"max_parallel" integer DEFAULT 1 NOT NULL,
	"total_runs" integer DEFAULT 0 NOT NULL,
	"dispatched_runs" integer DEFAULT 0 NOT NULL,
	"dispatched_through" timestamp with time zone,
	"newest_first" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."workflow_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."workflow_runs" ADD COLUMN "logical_interval_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflow_runs" ADD COLUMN "logical_interval_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflow_runs" ADD COLUMN "parent_run_id" uuid;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflow_runs" ADD COLUMN "parent_task_id" text;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflow_runs" ADD COLUMN "backfill_id" uuid;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflow_runs" ADD COLUMN "sla_breached" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflow_runs" ADD COLUMN "workflow_version" integer;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "catchup" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "expected_duration_ms" integer;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "git_source" jsonb;--> statement-breakpoint
CREATE INDEX "workflow_backfills_ws_created_idx" ON "ibrahim"."workflow_backfills" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_versions_wf_version_uq" ON "ibrahim"."workflow_versions" USING btree ("workflow_id","version");--> statement-breakpoint
CREATE INDEX "workflow_versions_ws_created_idx" ON "ibrahim"."workflow_versions" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_interval_idx" ON "ibrahim"."workflow_runs" USING btree ("workflow_id","logical_interval_start");--> statement-breakpoint
CREATE INDEX "workflow_runs_backfill_idx" ON "ibrahim"."workflow_runs" USING btree ("backfill_id");