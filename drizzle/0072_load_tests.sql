-- K6_TESTING L0 — performance tests.
--
-- Three tables. A test's scenario, load profile and thresholds are one jsonb
-- document because they are edited, versioned and snapshotted together; a run
-- carries its own copy, so editing a test never rewrites what an old run did.
-- Samples taken while a run is live sit on the run row (bounded by the duration
-- cap), not in a table of points.
--
-- `load_test_runners` holds Docker daemons OTHER than the platform's own. The
-- platform's build host needs no row: a null runner_id means that one.
-- No FK on runner_id — a runner may be deleted while runs that used it remain.
CREATE TABLE IF NOT EXISTS "ibrahim"."load_test_runners" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"username" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"info" jsonb,
	"last_status" text,
	"last_error" text,
	"last_checked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "load_test_runners_ws_name_idx" ON "ibrahim"."load_test_runners" USING btree ("workspace_id","name");
--> statement-breakpoint
-- two rows can never both claim to be the default (the deploy_targets shape, 0046)
CREATE UNIQUE INDEX IF NOT EXISTS "load_test_runners_ws_default_idx" ON "ibrahim"."load_test_runners" USING btree ("workspace_id") WHERE "is_default";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."load_tests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"mode" text DEFAULT 'builder' NOT NULL,
	"definition" jsonb NOT NULL,
	"script" text DEFAULT '' NOT NULL,
	"runner_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "load_tests_ws_name_idx" ON "ibrahim"."load_tests" USING btree ("workspace_id","name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "load_tests_ws_updated_idx" ON "ibrahim"."load_tests" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."load_test_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"test_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"test_version" integer NOT NULL,
	"test_name" text NOT NULL,
	"mode" text NOT NULL,
	"definition" jsonb NOT NULL,
	"script" text DEFAULT '' NOT NULL,
	"engine" text DEFAULT 'k6' NOT NULL,
	"engine_image" text,
	"runner_id" uuid,
	"runner_label" text DEFAULT '' NOT NULL,
	"limits" jsonb,
	"summary" jsonb,
	"thresholds" jsonb,
	"series" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"logs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "load_test_runs_test_number_idx" ON "ibrahim"."load_test_runs" USING btree ("test_id","number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "load_test_runs_ws_created_idx" ON "ibrahim"."load_test_runs" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "load_test_runs_ws_status_idx" ON "ibrahim"."load_test_runs" USING btree ("workspace_id","status");
