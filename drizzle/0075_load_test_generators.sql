-- K6_TESTING L4 — distributed runs. A test may name several load generators with a weight each;
-- a run records what each one carried. Both default to an empty list, which reads as "one
-- generator, chosen by runner_id" — every row written before this behaves exactly as it did.
ALTER TABLE "ibrahim"."load_tests" ADD COLUMN IF NOT EXISTS "generators" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."load_test_runs" ADD COLUMN IF NOT EXISTS "generators" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
-- A runner may be a namespace on a registered cluster (kind 'k8s'): host is '' and port 0 there.
ALTER TABLE "ibrahim"."load_test_runners" ADD COLUMN IF NOT EXISTS "cluster_id" uuid;
--> statement-breakpoint
ALTER TABLE "ibrahim"."load_test_runners" ADD COLUMN IF NOT EXISTS "namespace" text;
