-- P1 platform retention, part 2: monthly RANGE partitioning for the highest-volume
-- append-only platform tables, so retention is DROP PARTITION instead of a DELETE
-- that churns the heap, the indexes and the WAL row by row.
--
--   analytics_events   PARTITION BY RANGE (ts)          PK (id, ts)
--   audit_logs         PARTITION BY RANGE (created_at)  PK (id, created_at)
--   pentest_exchanges  PARTITION BY RANGE (created_at)  PK (id, created_at)
--
-- Chosen because nothing references them (no inbound FOREIGN KEY anywhere — a
-- partitioned table's PK must include the partition key, which would break one) and
-- no code depends on `id` ALONE being unique: lookups by id still hit the PK's
-- leading column, and the beacon's ON CONFLICT DO NOTHING dedupes on (id, ts),
-- which a replayed batch repeats exactly (ts is stamped when the row is buffered).
--
-- Deliberately NOT partitioned:
--   infra_command_results  `command_id` is UNIQUE and recordResult relies on
--                          ON CONFLICT (command_id) for replay idempotency — a unique
--                          index on a partitioned table must include the partition
--                          key, which would let a replayed result in twice.
--   shedding_events        low volume (one row per shedding decision); the batched
--                          DELETE is already cheap there.
--   app_deploy_events      already has a (id, at) PK; left for a follow-up.
--
-- Per table, inside drizzle's single migration transaction:
--   rename → create the partitioned parent with LIKE (copies the exact column types,
--   NOT NULLs and defaults the live table has, enum schema included) → monthly
--   partitions from the oldest row's month (capped at 24 months back; older rows land
--   in DEFAULT) through 3 months ahead + DEFAULT → copy → drop the old table →
--   recreate the indexes under their original names.
-- The RENAME holds ACCESS EXCLUSIVE until commit, so reads and writes of these three
-- tables wait for the copy. Count the rows first on a large database (see the report
-- / docs/MIGRATIONS.md); code running during a rolling deploy is unaffected — the
-- table keeps its name and columns.
-- New months are created by the platform-retention job (src/modules/retention/partitions.ts).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- check-migrations: allow destructive
ALTER TABLE "ibrahim"."analytics_events" RENAME TO "analytics_events_unpartitioned";
--> statement-breakpoint
CREATE TABLE "ibrahim"."analytics_events" (
	LIKE "ibrahim"."analytics_events_unpartitioned" INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING STORAGE INCLUDING COMMENTS,
	CONSTRAINT "analytics_events_id_ts_pk" PRIMARY KEY ("id", "ts")
) PARTITION BY RANGE ("ts");
--> statement-breakpoint
-- check-migrations: allow destructive
ALTER TABLE "ibrahim"."audit_logs" RENAME TO "audit_logs_unpartitioned";
--> statement-breakpoint
CREATE TABLE "ibrahim"."audit_logs" (
	LIKE "ibrahim"."audit_logs_unpartitioned" INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING STORAGE INCLUDING COMMENTS,
	CONSTRAINT "audit_logs_id_created_at_pk" PRIMARY KEY ("id", "created_at")
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
-- check-migrations: allow destructive
ALTER TABLE "ibrahim"."pentest_exchanges" RENAME TO "pentest_exchanges_unpartitioned";
--> statement-breakpoint
CREATE TABLE "ibrahim"."pentest_exchanges" (
	LIKE "ibrahim"."pentest_exchanges_unpartitioned" INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING STORAGE INCLUDING COMMENTS,
	CONSTRAINT "pentest_exchanges_id_created_at_pk" PRIMARY KEY ("id", "created_at")
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
-- Monthly partitions, UTC month boundaries, named <table>_YYYY_MM (+ <table>_default).
DO $$
DECLARE
	spec text[];
	tbl text;
	col text;
	oldest timestamp;
	m timestamp;
	floor_m timestamp := date_trunc('month', now() AT TIME ZONE 'UTC') - interval '24 months';
	stop timestamp := date_trunc('month', now() AT TIME ZONE 'UTC') + interval '4 months';
BEGIN
	FOREACH spec SLICE 1 IN ARRAY ARRAY[
		ARRAY['analytics_events', 'ts'],
		ARRAY['audit_logs', 'created_at'],
		ARRAY['pentest_exchanges', 'created_at']
	] LOOP
		tbl := spec[1];
		col := spec[2];
		EXECUTE format('SELECT date_trunc(''month'', min(%I) AT TIME ZONE ''UTC'') FROM ibrahim.%I', col, tbl || '_unpartitioned')
			INTO oldest;
		m := greatest(coalesce(oldest, date_trunc('month', now() AT TIME ZONE 'UTC')), floor_m);
		m := least(m, date_trunc('month', now() AT TIME ZONE 'UTC'));
		WHILE m < stop LOOP
			EXECUTE format(
				'CREATE TABLE IF NOT EXISTS ibrahim.%I PARTITION OF ibrahim.%I FOR VALUES FROM (%L) TO (%L)',
				tbl || '_' || to_char(m, 'YYYY_MM'),
				tbl,
				(m AT TIME ZONE 'UTC'),
				((m + interval '1 month') AT TIME ZONE 'UTC')
			);
			m := m + interval '1 month';
		END LOOP;
		EXECUTE format('CREATE TABLE IF NOT EXISTS ibrahim.%I PARTITION OF ibrahim.%I DEFAULT', tbl || '_default', tbl);
	END LOOP;
END
$$;
--> statement-breakpoint
INSERT INTO "ibrahim"."analytics_events" SELECT * FROM "ibrahim"."analytics_events_unpartitioned";
--> statement-breakpoint
INSERT INTO "ibrahim"."audit_logs" SELECT * FROM "ibrahim"."audit_logs_unpartitioned";
--> statement-breakpoint
INSERT INTO "ibrahim"."pentest_exchanges" SELECT * FROM "ibrahim"."pentest_exchanges_unpartitioned";
--> statement-breakpoint
-- check-migrations: allow destructive
DROP TABLE "ibrahim"."analytics_events_unpartitioned";
--> statement-breakpoint
-- check-migrations: allow destructive
DROP TABLE "ibrahim"."audit_logs_unpartitioned";
--> statement-breakpoint
-- check-migrations: allow destructive
DROP TABLE "ibrahim"."pentest_exchanges_unpartitioned";
--> statement-breakpoint
-- Indexes on the parent cascade to every partition, present and future. Built after
-- the copy (faster than maintaining them row by row), under the original names, which
-- the DROPs above freed.
CREATE INDEX "analytics_events_project_ts_idx" ON "ibrahim"."analytics_events" USING btree ("project_id", "ts");
--> statement-breakpoint
CREATE INDEX "analytics_events_ts_idx" ON "ibrahim"."analytics_events" USING btree ("ts");
--> statement-breakpoint
CREATE INDEX "audit_logs_ws_created_idx" ON "ibrahim"."audit_logs" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX "audit_logs_created_idx" ON "ibrahim"."audit_logs" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX "pentest_exchanges_ws_created_idx" ON "ibrahim"."pentest_exchanges" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX "pentest_exchanges_target_created_idx" ON "ibrahim"."pentest_exchanges" USING btree ("target_id", "created_at");
--> statement-breakpoint
CREATE INDEX "pentest_exchanges_root_idx" ON "ibrahim"."pentest_exchanges" USING btree ("root_id");
--> statement-breakpoint
CREATE INDEX "pentest_exchanges_created_idx" ON "ibrahim"."pentest_exchanges" USING btree ("created_at");
