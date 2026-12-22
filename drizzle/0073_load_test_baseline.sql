-- K6_TESTING L2 — the run a test's later runs are compared against. One nullable column: a
-- baseline is a pointer to a run that already exists, not a copy of its numbers. No FK, the way
-- a run carries none to its runner: deleting the test deletes its runs and this row together.
ALTER TABLE "ibrahim"."load_tests" ADD COLUMN IF NOT EXISTS "baseline_run_id" uuid;
