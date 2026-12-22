-- P1 platform retention: the sweep (src/modules/retention) deletes by age across
-- every workspace, so each swept table needs an index that LEADS with its time
-- column. The existing (workspace_id|project_id|node_id|app_id, ts) indexes cannot
-- answer "oldest rows anywhere" without a full scan.
--
-- Plain CREATE INDEX, not CONCURRENTLY: drizzle-kit migrate runs every pending
-- migration inside one transaction, where CONCURRENTLY is refused. On a large
-- production table, run the same statements by hand with CONCURRENTLY first
-- (IF NOT EXISTS then makes this file a no-op). workflow_runs / pipeline_runs are
-- partitioned, and an index on a partitioned parent cannot be built concurrently
-- at all — create it per partition CONCURRENTLY, then on the parent ONLY + ATTACH.
-- check-migrations: allow-file prebuilt-concurrently
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_logs_created_idx" ON "ibrahim"."audit_logs" ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "analytics_events_ts_idx" ON "ibrahim"."analytics_events" ("ts");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "infra_command_results_received_idx" ON "ibrahim"."infra_command_results" ("received_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pentest_exchanges_created_idx" ON "ibrahim"."pentest_exchanges" ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shedding_events_created_idx" ON "ibrahim"."shedding_events" ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_deploy_events_at_idx" ON "ibrahim"."app_deploy_events" ("at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_created_idx" ON "ibrahim"."workflow_runs" ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pipeline_runs_created_idx" ON "ibrahim"."pipeline_runs" ("created_at");
