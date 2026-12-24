-- One-click databases on a Fleet Agent host: one row per database Ibrahim created as a
-- Docker container with its own volume (agent-go/database.go). The password is in the
-- vault (owner type host_database), never in this table and never in a command row.
CREATE TABLE IF NOT EXISTS "ibrahim"."host_databases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"name" text NOT NULL,
	"engine" text NOT NULL,
	"version" text NOT NULL,
	"port" integer NOT NULL,
	"secondary_port" integer,
	"access" text DEFAULT 'local' NOT NULL,
	"memory_mb" integer,
	"username" text NOT NULL,
	"database" text NOT NULL,
	"status" text DEFAULT 'creating' NOT NULL,
	"last_error" text,
	"command_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "host_databases_node_name_idx" ON "ibrahim"."host_databases" USING btree ("node_id","name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_databases_ws_idx" ON "ibrahim"."host_databases" USING btree ("workspace_id");
