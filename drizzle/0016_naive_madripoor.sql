CREATE TYPE "ibrahim"."app_event_phase" AS ENUM('pending', 'queued', 'building', 'testing', 'packaging', 'deploying', 'health_check', 'success', 'failed', 'canceled', 'rolled_back');--> statement-breakpoint
CREATE TYPE "ibrahim"."app_event_status" AS ENUM('info', 'running', 'success', 'failed', 'skipped');--> statement-breakpoint
CREATE TABLE "ibrahim"."app_deploy_events" (
	"id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"deployment_id" uuid,
	"run_id" uuid,
	"environment_id" uuid,
	"type" text NOT NULL,
	"phase" "ibrahim"."app_event_phase" NOT NULL,
	"status" "ibrahim"."app_event_status" DEFAULT 'info' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"duration_ms" integer,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_deploy_events_id_at_pk" PRIMARY KEY("id","at")
);
--> statement-breakpoint
CREATE INDEX "app_deploy_events_app_at_idx" ON "ibrahim"."app_deploy_events" USING btree ("app_id","at");--> statement-breakpoint
CREATE INDEX "app_deploy_events_deployment_idx" ON "ibrahim"."app_deploy_events" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "app_deploy_events_run_idx" ON "ibrahim"."app_deploy_events" USING btree ("run_id");