-- docs/APPS.md — the application identity contract. One new table, nothing existing touched.
--   app_relations  relationships an operator added by hand (`confirmed`) or derived ones they
--                  rejected (`rejected` + derived_key). Everything else is derived on read.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."app_relations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"environment_id" uuid,
	"kind" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"entity_name" text DEFAULT '' NOT NULL,
	"ref" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'confirmed' NOT NULL,
	"derived_key" text,
	"evidence" text DEFAULT '' NOT NULL,
	"valid_from" timestamp with time zone,
	"valid_to" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_relations_app_idx" ON "ibrahim"."app_relations" USING btree ("workspace_id", "app_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_relations_derived_idx" ON "ibrahim"."app_relations" USING btree ("app_id", "derived_key") WHERE "derived_key" IS NOT NULL;
