CREATE TYPE "ibrahim"."app_failure_source" AS ENUM('pipeline', 'deployment', 'k8s', 'unknown');--> statement-breakpoint
CREATE TABLE "ibrahim"."app_failure_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid,
	"cause" text NOT NULL,
	"matcher" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"copy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"autofix" jsonb,
	"priority" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"builtin" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."app_failures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"deployment_id" uuid,
	"run_id" uuid,
	"environment_id" uuid,
	"cause" text NOT NULL,
	"rule_id" uuid,
	"source" "ibrahim"."app_failure_source" DEFAULT 'unknown' NOT NULL,
	"phase" "ibrahim"."app_event_phase" DEFAULT 'failed' NOT NULL,
	"what" text NOT NULL,
	"why" text DEFAULT '' NOT NULL,
	"fix" jsonb,
	"confidence" integer DEFAULT 0 NOT NULL,
	"log_tail" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"resolved_by" jsonb,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "app_failure_rules_ws_idx" ON "ibrahim"."app_failure_rules" USING btree ("workspace_id","priority");--> statement-breakpoint
CREATE UNIQUE INDEX "app_failure_rules_scope_cause_idx" ON "ibrahim"."app_failure_rules" USING btree ("workspace_id","cause");--> statement-breakpoint
CREATE UNIQUE INDEX "app_failure_rules_builtin_cause_idx" ON "ibrahim"."app_failure_rules" USING btree ("cause") WHERE "ibrahim"."app_failure_rules"."workspace_id" IS NULL;--> statement-breakpoint
CREATE INDEX "app_failures_app_created_idx" ON "ibrahim"."app_failures" USING btree ("app_id","created_at");--> statement-breakpoint
CREATE INDEX "app_failures_deployment_idx" ON "ibrahim"."app_failures" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "app_failures_run_idx" ON "ibrahim"."app_failures" USING btree ("run_id");