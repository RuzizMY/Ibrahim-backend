-- NOTION_STYLE.md milestone 3 — page databases and workspace page templates.
--
-- A database is hosted by a page (`page_databases.page_id`); each row is a child page of
-- the host, recorded in `page_database_rows`. Archiving the host page archives the rows
-- with it through the existing page tree, so nothing here needs its own trash.
--
-- `page_database_cells.value` is the canonical JSON. The typed columns (text/number/date/
-- bool) are projections written alongside it so view filters and sorts are indexed SQL.
--
-- `page_templates` / `page_template_versions` hold workspace-authored templates; each save
-- appends a version, and instantiation may pin any version. Purely additive migration.
CREATE TABLE IF NOT EXISTS "ibrahim"."page_databases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"inline" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "page_databases_page_idx" ON "ibrahim"."page_databases" USING btree ("page_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_databases_ws_idx" ON "ibrahim"."page_databases" USING btree ("workspace_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."page_database_properties" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_database_properties_db_idx" ON "ibrahim"."page_database_properties" USING btree ("database_id","position");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."page_database_views" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_database_views_db_idx" ON "ibrahim"."page_database_views" USING btree ("database_id","position");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."page_database_rows" (
	"page_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_database_rows_db_idx" ON "ibrahim"."page_database_rows" USING btree ("database_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."page_database_cells" (
	"row_id" uuid NOT NULL,
	"property_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"value" jsonb NOT NULL,
	"text_value" text,
	"number_value" double precision,
	"date_value" timestamp with time zone,
	"date_end_value" timestamp with time zone,
	"bool_value" boolean,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_database_cells_row_id_property_id_pk" PRIMARY KEY("row_id","property_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_database_cells_prop_text_idx" ON "ibrahim"."page_database_cells" USING btree ("property_id","text_value");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_database_cells_prop_number_idx" ON "ibrahim"."page_database_cells" USING btree ("property_id","number_value");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_database_cells_prop_date_idx" ON "ibrahim"."page_database_cells" USING btree ("property_id","date_value");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_database_cells_db_idx" ON "ibrahim"."page_database_cells" USING btree ("database_id");
--> statement-breakpoint
-- multi-select / person / relation filters use `value @> '["id"]'`
CREATE INDEX IF NOT EXISTS "page_database_cells_value_gin_idx" ON "ibrahim"."page_database_cells" USING GIN ("value" jsonb_path_ops);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."page_templates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"category" text DEFAULT 'custom' NOT NULL,
	"icon" jsonb,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_page_id" uuid,
	"latest_version" integer DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "page_templates_ws_idx" ON "ibrahim"."page_templates" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."page_template_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"template_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"variables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"page_count" integer DEFAULT 0 NOT NULL,
	"block_count" integer DEFAULT 0 NOT NULL,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "page_template_versions_tpl_version_idx" ON "ibrahim"."page_template_versions" USING btree ("template_id","version");
