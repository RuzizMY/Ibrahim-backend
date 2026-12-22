CREATE TYPE "ibrahim"."workflow_task_status" AS ENUM('pending', 'scheduled', 'running', 'success', 'error', 'skipped', 'upstream_failed', 'canceled');--> statement-breakpoint
CREATE TABLE "ibrahim"."workflow_task_runs" (
	"id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"task_id" text NOT NULL,
	"map_index" integer,
	"attempt" integer DEFAULT 1 NOT NULL,
	"status" "ibrahim"."workflow_task_status" DEFAULT 'pending' NOT NULL,
	"executor" jsonb,
	"input_refs" jsonb,
	"output" jsonb,
	"output_ref" jsonb,
	"logs_ref" text,
	"reused_from_run_id" uuid,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_task_runs_id_created_at_pk" PRIMARY KEY("id","created_at")
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ALTER COLUMN "action" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "tasks" jsonb;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "max_parallel_tasks" integer DEFAULT 4 NOT NULL;--> statement-breakpoint
CREATE INDEX "workflow_task_runs_run_task_idx" ON "ibrahim"."workflow_task_runs" USING btree ("run_id","task_id","map_index");--> statement-breakpoint
CREATE INDEX "workflow_task_runs_ws_created_idx" ON "ibrahim"."workflow_task_runs" USING btree ("workspace_id","created_at");