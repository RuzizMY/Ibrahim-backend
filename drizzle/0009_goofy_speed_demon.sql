CREATE TYPE "ibrahim"."remediation_execution_status" AS ENUM('running', 'succeeded', 'failed', 'skipped', 'escalated');--> statement-breakpoint
CREATE TABLE "ibrahim"."maintenance_windows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"scope" jsonb DEFAULT '{"kind":"all"}'::jsonb NOT NULL,
	"cron" text NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"duration_seconds" integer NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."remediation_executions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"policy_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"status" "ibrahim"."remediation_execution_status" DEFAULT 'running' NOT NULL,
	"dry_run" boolean DEFAULT false NOT NULL,
	"trigger" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"command_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"skip_reason" text,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."remediation_policies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"dry_run" boolean DEFAULT true NOT NULL,
	"trigger" jsonb NOT NULL,
	"target" jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"escalation" jsonb,
	"cooldown_seconds" integer DEFAULT 300 NOT NULL,
	"max_per_window" integer DEFAULT 3 NOT NULL,
	"window_seconds" integer DEFAULT 3600 NOT NULL,
	"max_nodes" integer DEFAULT 1 NOT NULL,
	"last_triggered_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."remediation_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"kill_switch" boolean DEFAULT false NOT NULL,
	"kill_switch_by" uuid,
	"kill_switch_at" timestamp with time zone,
	"kill_switch_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_windows_ws_name_idx" ON "ibrahim"."maintenance_windows" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE INDEX "remediation_executions_ws_started_idx" ON "ibrahim"."remediation_executions" USING btree ("workspace_id","started_at");--> statement-breakpoint
CREATE INDEX "remediation_executions_policy_started_idx" ON "ibrahim"."remediation_executions" USING btree ("policy_id","started_at");--> statement-breakpoint
CREATE INDEX "remediation_executions_node_started_idx" ON "ibrahim"."remediation_executions" USING btree ("node_id","started_at");--> statement-breakpoint
CREATE INDEX "remediation_policies_ws_created_idx" ON "ibrahim"."remediation_policies" USING btree ("workspace_id","created_at");