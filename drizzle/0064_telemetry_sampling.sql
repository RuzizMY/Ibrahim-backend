-- DATADOG_IMPLT_2 O3c — server-side trace sampling for direct OTLP.
--
-- One row per workspace that chose to sample; no row keeps every trace, so every
-- workspace that exists behaves exactly as before. Applies only to spans sent with a
-- workspace token — an agent's traces are tail-sampled by its own collector (config in
-- `telemetry_collectors.otlp`, no migration), and sampling them twice would multiply the
-- rates. Kept by `hash(trace_id) < trace_percent`, so a kept trace keeps all its spans;
-- error spans are always kept.
--
-- O3a/O3b (retention) need no migration: retention lives on Elasticsearch data streams,
-- and the tier comes from `workspace_limits.log_retention_tier` (0063).
CREATE TABLE IF NOT EXISTS "ibrahim"."telemetry_sampling" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"trace_percent" double precision NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "telemetry_sampling_ws_idx" ON "ibrahim"."telemetry_sampling" USING btree ("workspace_id");
