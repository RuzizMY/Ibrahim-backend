ALTER TYPE "ibrahim"."workflow_run_trigger" ADD VALUE 'support';--> statement-breakpoint
ALTER TABLE "ibrahim"."support_cases" ADD COLUMN "first_response_breached_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ibrahim"."support_cases" ADD COLUMN "resolution_breached_at" timestamp with time zone;