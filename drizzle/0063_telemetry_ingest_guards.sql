-- DATADOG_IMPLT_2 O2 — ingest guards.
--
-- `workspace_limits` is the table MULTI_TENANT T1.6 names, created here with only its
-- telemetry columns. Every column is NULLABLE and null means "follow the deployment's
-- TELEMETRY_DEFAULT_*", so a workspace with no row — every workspace that exists —
-- behaves exactly as the env says. 0 means unlimited. T1.6 adds its other columns to
-- the same row later. There is no tenant-facing write route on purpose: a workspace
-- admin raising their own quota would make the quota decorative.
--
-- `telemetry_drop_labels` is the hard cardinality control: a metric-name glob plus a
-- label key, stripped at ingest before the point is counted or stored. A human adds a
-- rule; nothing is dropped automatically, because an HLL estimate cannot say which
-- series is the "new" one.
CREATE TABLE IF NOT EXISTS "ibrahim"."workspace_limits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"telemetry_bytes_per_day" bigint,
	"telemetry_records_per_second" integer,
	"metric_series_per_day" integer,
	"log_retention_tier" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_limits_ws_idx" ON "ibrahim"."workspace_limits" USING btree ("workspace_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."telemetry_drop_labels" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"metric_pattern" text NOT NULL,
	"label_key" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "telemetry_drop_labels_rule_idx" ON "ibrahim"."telemetry_drop_labels" USING btree ("workspace_id","metric_pattern","label_key");
