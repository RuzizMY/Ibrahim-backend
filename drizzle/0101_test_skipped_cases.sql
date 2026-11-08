-- docs/CI_GAPS.md B3 — which test cases a build skipped, so an incident can say
-- "this release skipped checkout.test.ts". Additive; existing rows read as "none recorded".
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "ibrahim"."test_runs" ADD COLUMN IF NOT EXISTS "skipped_cases" jsonb DEFAULT '[]'::jsonb NOT NULL;
