CREATE TYPE "ibrahim"."infra_file_transfer_direction" AS ENUM('upload', 'download');--> statement-breakpoint
CREATE TYPE "ibrahim"."infra_file_transfer_status" AS ENUM('pending', 'transferring', 'completed', 'failed', 'aborted');--> statement-breakpoint
CREATE TYPE "ibrahim"."service_priority_kind" AS ENUM('systemd', 'docker', 'pm2');--> statement-breakpoint
CREATE TYPE "ibrahim"."service_priority_tier" AS ENUM('critical', 'high', 'medium', 'low');--> statement-breakpoint
CREATE TYPE "ibrahim"."shedding_event_action" AS ENUM('shed', 'restore', 'skipped');--> statement-breakpoint
CREATE TABLE "ibrahim"."infra_file_transfers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"direction" "ibrahim"."infra_file_transfer_direction" NOT NULL,
	"path" text NOT NULL,
	"object_key" text NOT NULL,
	"upload_id" text,
	"size_bytes" integer,
	"part_size_bytes" integer NOT NULL,
	"parts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "ibrahim"."infra_file_transfer_status" DEFAULT 'pending' NOT NULL,
	"command_id" uuid,
	"error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."service_priority" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"service" text NOT NULL,
	"kind" "ibrahim"."service_priority_kind" DEFAULT 'systemd' NOT NULL,
	"tier" "ibrahim"."service_priority_tier" DEFAULT 'medium' NOT NULL,
	"depends_on" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."shedding_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"action" "ibrahim"."shedding_event_action" NOT NULL,
	"service" text,
	"tier" "ibrahim"."service_priority_tier",
	"value" real,
	"reason" text DEFAULT '' NOT NULL,
	"command_id" uuid,
	"dry_run" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."shedding_settings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"dry_run" boolean DEFAULT true NOT NULL,
	"metric" text DEFAULT 'memory' NOT NULL,
	"shed_threshold" real DEFAULT 85 NOT NULL,
	"restore_threshold" real DEFAULT 65 NOT NULL,
	"sustain_seconds" integer DEFAULT 300 NOT NULL,
	"settle_seconds" integer DEFAULT 600 NOT NULL,
	"min_dwell_seconds" integer DEFAULT 120 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."shedding_state" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"shed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pressure_since" timestamp with time zone,
	"recovered_since" timestamp with time zone,
	"last_action_at" timestamp with time zone,
	"last_value" real,
	"last_evaluated_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "infra_file_transfers_node_created_idx" ON "ibrahim"."infra_file_transfers" USING btree ("node_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "service_priority_node_service_idx" ON "ibrahim"."service_priority" USING btree ("node_id","service");--> statement-breakpoint
CREATE INDEX "service_priority_ws_idx" ON "ibrahim"."service_priority" USING btree ("workspace_id","node_id");--> statement-breakpoint
CREATE INDEX "shedding_events_node_created_idx" ON "ibrahim"."shedding_events" USING btree ("node_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shedding_settings_node_idx" ON "ibrahim"."shedding_settings" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "shedding_state_ws_idx" ON "ibrahim"."shedding_state" USING btree ("workspace_id");