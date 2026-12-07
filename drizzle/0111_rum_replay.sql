-- docs/ANALYTICS.md R4 — session replay, per application. Recordings live in object storage
-- (rum-replay/<workspace>/<app>/<day>/<session>/<seq>.json[.gz]), never in Postgres or
-- Elasticsearch; these columns are the switch, the sampling, who may watch, and the
-- operator-owned limits (no write route, the O2 reasoning). Off by default (§7.6).
ALTER TABLE "ibrahim"."rum_app_settings" ADD COLUMN IF NOT EXISTS "replay_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."rum_app_settings" ADD COLUMN IF NOT EXISTS "replay_sample_rate" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."rum_app_settings" ADD COLUMN IF NOT EXISTS "replay_on_error_sample_rate" double precision DEFAULT 0.1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."rum_app_settings" ADD COLUMN IF NOT EXISTS "replay_allow_unmask" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."rum_app_settings" ADD COLUMN IF NOT EXISTS "replay_viewer_role" text DEFAULT 'admin' NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."rum_app_settings" ADD COLUMN IF NOT EXISTS "replay_sessions_per_day" integer;
--> statement-breakpoint
ALTER TABLE "ibrahim"."rum_app_settings" ADD COLUMN IF NOT EXISTS "replay_bytes_per_day" bigint;
