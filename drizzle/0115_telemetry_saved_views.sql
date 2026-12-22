-- Saved views over the platform telemetry store (`/logs` → Advanced).
--
-- A new table rather than a widened `saved_searches`: that one is bound to a
-- connected Elasticsearch source (source_id NOT NULL, the §5.2 delete guard, the
-- query proxy at execute time) and keeps only eq/neq filters, so a log view saved
-- there would come back without its operators, columns or window. The name is
-- unique per workspace and explorer so "save" over an existing one is an overwrite.
CREATE TABLE IF NOT EXISTS "ibrahim"."telemetry_saved_views" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"signal" text NOT NULL,
	"name" text NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"filters" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"range" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telemetry_saved_views_signal_chk" CHECK ("signal" in ('logs', 'traces', 'events'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "telemetry_saved_views_ws_signal_idx" ON "ibrahim"."telemetry_saved_views" USING btree ("workspace_id","signal","updated_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "telemetry_saved_views_ws_signal_name_idx" ON "ibrahim"."telemetry_saved_views" USING btree ("workspace_id","signal","name");
