-- docs/CI_GAPS.md G8 — the workspace step library: private, versioned steps and job templates
-- (`uses: ws/<name>@<version>`). Two new tables, nothing existing touched.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."pipeline_library_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pipeline_library_items_ws_name_idx" ON "ibrahim"."pipeline_library_items" USING btree ("workspace_id","name");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."pipeline_library_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"inputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"definition" jsonb NOT NULL,
	"changelog" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pipeline_library_versions_item_version_idx" ON "ibrahim"."pipeline_library_versions" USING btree ("item_id","version");
