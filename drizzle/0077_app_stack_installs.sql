-- Container stacks: Debezium + Kafka, PostgreSQL, Redis, … installed either as a docker compose
-- bundle on a fleet node (target 'docker') or as objects on a registered cluster (target
-- 'kubernetes'). The catalog is code; this is the record of what was installed where. Generated
-- passwords are deliberately not stored — they are returned once and live in the host's `.env`.
CREATE TABLE IF NOT EXISTS "ibrahim"."app_stack_installs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"stack_id" text NOT NULL,
	"target" text DEFAULT 'docker' NOT NULL,
	"node_id" uuid,
	"cluster_id" uuid,
	"name" text NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"host" text,
	"status" text DEFAULT 'installing' NOT NULL,
	"services" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"command_id" uuid,
	"checked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_stack_installs_ws_created_idx" ON "ibrahim"."app_stack_installs" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_stack_installs_node_idx" ON "ibrahim"."app_stack_installs" USING btree ("node_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_stack_installs_cluster_idx" ON "ibrahim"."app_stack_installs" USING btree ("cluster_id");
