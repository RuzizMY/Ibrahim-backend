CREATE TYPE "ibrahim"."infra_command_actor_type" AS ENUM('user', 'rule', 'schedule');--> statement-breakpoint
CREATE TYPE "ibrahim"."infra_command_status" AS ENUM('pending', 'dispatched', 'ok', 'failed', 'rejected', 'timeout', 'cancelled');--> statement-breakpoint
CREATE TABLE "ibrahim"."infra_command_results" (
	"id" uuid PRIMARY KEY NOT NULL,
	"command_id" uuid NOT NULL,
	"status" "ibrahim"."infra_command_status" NOT NULL,
	"exit_code" integer,
	"stdout" text,
	"stderr" text,
	"stdout_ref" text,
	"stderr_ref" text,
	"duration_ms" integer,
	"agent_version" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."infra_commands" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"action" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_type" "ibrahim"."infra_command_actor_type" DEFAULT 'user' NOT NULL,
	"actor_id" uuid,
	"approved_by" uuid,
	"status" "ibrahim"."infra_command_status" DEFAULT 'pending' NOT NULL,
	"timeout_ms" integer NOT NULL,
	"signature" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"dispatched_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."infra_node_policy" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"allowed_actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allowed_paths" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allowed_services" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requires_approval" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "infra_command_results_command_idx" ON "ibrahim"."infra_command_results" USING btree ("command_id");--> statement-breakpoint
CREATE INDEX "infra_commands_node_issued_idx" ON "ibrahim"."infra_commands" USING btree ("node_id","issued_at");--> statement-breakpoint
CREATE INDEX "infra_commands_ws_issued_idx" ON "ibrahim"."infra_commands" USING btree ("workspace_id","issued_at");--> statement-breakpoint
CREATE INDEX "infra_commands_status_expires_idx" ON "ibrahim"."infra_commands" USING btree ("status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "infra_node_policy_node_idx" ON "ibrahim"."infra_node_policy" USING btree ("node_id");