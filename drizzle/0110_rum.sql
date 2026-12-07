-- docs/ANALYTICS.md R0 — real-user monitoring configuration. Event data never lands in
-- Postgres (§3: it goes to the `ibrahim-rum` Elasticsearch data stream); these tables hold
-- the public, origin-bound ingest key and the per-application settings + limits.
CREATE TABLE IF NOT EXISTS "ibrahim"."rum_keys" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "application_id" uuid NOT NULL,
  "name" text DEFAULT 'Browser' NOT NULL,
  "key" text NOT NULL,
  "origins" text[] DEFAULT '{}' NOT NULL,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rum_keys_key_idx" ON "ibrahim"."rum_keys" ("key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rum_keys_app_idx" ON "ibrahim"."rum_keys" ("workspace_id", "application_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."rum_app_settings" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "application_id" uuid NOT NULL,
  "query_allow_list" text[],
  "events_per_day" bigint,
  "events_per_second" integer,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rum_app_settings_app_idx" ON "ibrahim"."rum_app_settings" ("application_id");
