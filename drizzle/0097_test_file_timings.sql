-- docs/CI_GAPS.md G6 — per-file test durations, read by the `test-split` step to balance
-- `parallelism: N` nodes. Additive; existing rows read as "no timings" and split by size.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "ibrahim"."test_runs" ADD COLUMN IF NOT EXISTS "file_timings" jsonb DEFAULT '{}'::jsonb NOT NULL;
