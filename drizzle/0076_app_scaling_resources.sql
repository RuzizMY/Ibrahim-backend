-- What each instance asks the scheduler for (CPU / memory requests, optional memory limit).
-- Nullable: null means "never set here", and the Deployment's own resources are left alone.
ALTER TABLE "ibrahim"."app_scaling" ADD COLUMN IF NOT EXISTS "resources" jsonb;
