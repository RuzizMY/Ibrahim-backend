CREATE TYPE "ibrahim"."telemetry_collector_status" AS ENUM('pending', 'applied', 'failed');--> statement-breakpoint
CREATE TABLE "ibrahim"."telemetry_collectors" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"otlp" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resource" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"desired_hash" text DEFAULT '' NOT NULL,
	"applied_version" integer,
	"applied_at" timestamp with time zone,
	"status" "ibrahim"."telemetry_collector_status" DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"reported" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reported_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_collectors_node_idx" ON "ibrahim"."telemetry_collectors" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "telemetry_collectors_ws_idx" ON "ibrahim"."telemetry_collectors" USING btree ("workspace_id","created_at");