ALTER TYPE "ibrahim"."observe_env" ADD VALUE 'development';--> statement-breakpoint
ALTER TYPE "ibrahim"."observe_env" ADD VALUE 'other';--> statement-breakpoint
CREATE TABLE "ibrahim"."telemetry_services" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"environment" text NOT NULL,
	"signals" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"node_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"monitored_service_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_services_ws_name_env_idx" ON "ibrahim"."telemetry_services" USING btree ("workspace_id","name","environment");--> statement-breakpoint
CREATE INDEX "telemetry_services_ws_seen_idx" ON "ibrahim"."telemetry_services" USING btree ("workspace_id","last_seen_at");