-- P4 — SLO objects with error budgets. Burn-rate alerts are alert rules with a `slo`
-- condition, so they need no table of their own.
CREATE TABLE IF NOT EXISTS "ibrahim"."slos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"sli" jsonb NOT NULL,
	"objective_pct" double precision NOT NULL,
	"window_days" integer DEFAULT 30 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "slos_ws_created_idx" ON "ibrahim"."slos" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "slos_service_idx" ON "ibrahim"."slos" USING btree ("service_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "slos_ws_name_idx" ON "ibrahim"."slos" USING btree ("workspace_id","name");
