-- K6_TESTING L3 — hosts a workspace has approved as load test targets. A list of its own rather
-- than rows in `egress_allowlist`: that table answers "may the SERVER reach this private address",
-- this one answers "may this workspace point generated load at this host", and an admin who said
-- yes to one has not said yes to the other.
CREATE TABLE IF NOT EXISTS "ibrahim"."load_test_targets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"host" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "load_test_targets_ws_host_idx" ON "ibrahim"."load_test_targets" USING btree ("workspace_id","host");
