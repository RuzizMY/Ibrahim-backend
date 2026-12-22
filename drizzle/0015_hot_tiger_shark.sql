CREATE TYPE "ibrahim"."app_env_slot" AS ENUM('dev', 'staging', 'production');--> statement-breakpoint
CREATE TYPE "ibrahim"."app_kind" AS ENUM('web', 'api', 'static', 'docker', 'worker', 'k8s');--> statement-breakpoint
CREATE TYPE "ibrahim"."app_status" AS ENUM('never_deployed', 'deploying', 'healthy', 'failed');--> statement-breakpoint
CREATE TABLE "ibrahim"."app_environments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slot" "ibrahim"."app_env_slot" NOT NULL,
	"branch_pattern" text DEFAULT 'main' NOT NULL,
	"auto_deploy" boolean DEFAULT false NOT NULL,
	"target_id" uuid,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."applications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" "ibrahim"."app_kind" DEFAULT 'web' NOT NULL,
	"project_id" uuid,
	"service_id" uuid,
	"detected" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "ibrahim"."app_status" DEFAULT 'never_deployed' NOT NULL,
	"current_deployment_id" uuid,
	"labels" text[] DEFAULT '{}' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "app_environments_app_order_idx" ON "ibrahim"."app_environments" USING btree ("app_id","order");--> statement-breakpoint
CREATE UNIQUE INDEX "app_environments_app_name_idx" ON "ibrahim"."app_environments" USING btree ("app_id","name");--> statement-breakpoint
CREATE INDEX "applications_ws_created_idx" ON "ibrahim"."applications" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "applications_ws_slug_idx" ON "ibrahim"."applications" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "applications_project_idx" ON "ibrahim"."applications" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "applications_service_idx" ON "ibrahim"."applications" USING btree ("service_id");