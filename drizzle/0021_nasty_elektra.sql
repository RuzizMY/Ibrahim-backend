CREATE TABLE "ibrahim"."workflow_datasets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"workflow_id" uuid,
	"run_id" uuid,
	"task_id" text,
	"attempt" integer,
	"uri" text NOT NULL,
	"format" text NOT NULL,
	"rows" bigint,
	"bytes" bigint,
	"partitions" integer,
	"schema" jsonb,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "workflow_datasets_ws_created_idx" ON "ibrahim"."workflow_datasets" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workflow_datasets_run_idx" ON "ibrahim"."workflow_datasets" USING btree ("run_id","task_id");--> statement-breakpoint
CREATE INDEX "workflow_datasets_expires_idx" ON "ibrahim"."workflow_datasets" USING btree ("expires_at");