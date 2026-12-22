CREATE TABLE "ibrahim"."workflow_pools" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slots" integer DEFAULT 4 NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "max_active_runs" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."workflows" ADD COLUMN "executor_approval" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_pools_ws_name_uq" ON "ibrahim"."workflow_pools" USING btree ("workspace_id","name");