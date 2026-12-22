-- Saved SQL scripts for the SQL console.
--
-- A new table rather than a widened `saved_searches`: that one is
-- Elasticsearch-shaped (index_pattern, time_field, query_language, filters) and
-- every one of those columns is meaningless for a SQL script.
--
-- `source_id` carries no FK and no §5.2 dependents guard on purpose — it only
-- remembers which connection the script was last run against, and a script must
-- outlive the connection it was drafted on. The name is unique per workspace so
-- "save" over an existing script is a deliberate overwrite, not a duplicate.
CREATE TABLE IF NOT EXISTS "ibrahim"."sql_scripts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"sql" text DEFAULT '' NOT NULL,
	"source_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sql_scripts_ws_updated_idx" ON "ibrahim"."sql_scripts" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sql_scripts_source_idx" ON "ibrahim"."sql_scripts" USING btree ("source_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sql_scripts_ws_name_idx" ON "ibrahim"."sql_scripts" USING btree ("workspace_id","name");
