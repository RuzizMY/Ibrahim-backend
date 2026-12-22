-- docs/PLATFORM_SETTINGS.md P0 + P1 — deployment-wide settings edited from
-- /settings → Platform, their change history, and the build-host registry.
-- Three new tables, nothing existing touched: no rows = every process behaves
-- exactly as its environment says, and every run uses DOCKER_HOST as before.
CREATE TABLE IF NOT EXISTS "ibrahim"."platform_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."platform_setting_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"old_value" text,
	"new_value" text,
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- check-migrations: allow index-not-concurrent
-- a new, empty table; a plain build is instant.
CREATE INDEX IF NOT EXISTS "platform_setting_versions_key_idx" ON "ibrahim"."platform_setting_versions" USING btree ("key","changed_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."build_hosts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"docker_host" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"draining" boolean DEFAULT false NOT NULL,
	"max_runs" integer DEFAULT 3 NOT NULL,
	"build_slots" integer DEFAULT 1 NOT NULL,
	"buildkit_addr" text DEFAULT '' NOT NULL,
	"buildkit_network" text DEFAULT '' NOT NULL,
	"buildkit_concurrency" integer,
	"last_check" jsonb,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- check-migrations: allow index-not-concurrent
-- a new, empty table; a plain build is instant.
CREATE UNIQUE INDEX IF NOT EXISTS "build_hosts_name_idx" ON "ibrahim"."build_hosts" USING btree ("name");
