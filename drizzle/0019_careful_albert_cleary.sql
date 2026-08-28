CREATE TYPE "ibrahim"."app_approval_status" AS ENUM('pending', 'approved', 'rejected', 'consumed', 'expired');--> statement-breakpoint
CREATE TABLE "ibrahim"."app_deploy_approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"run_id" uuid,
	"deployment_id" uuid,
	"commit_sha" text DEFAULT '' NOT NULL,
	"branch" text DEFAULT '' NOT NULL,
	"status" "ibrahim"."app_approval_status" DEFAULT 'pending' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"requested_by" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "app_deploy_approvals_app_created_idx" ON "ibrahim"."app_deploy_approvals" USING btree ("app_id","created_at");--> statement-breakpoint
CREATE INDEX "app_deploy_approvals_env_status_idx" ON "ibrahim"."app_deploy_approvals" USING btree ("environment_id","status");--> statement-breakpoint
CREATE INDEX "app_deploy_approvals_run_idx" ON "ibrahim"."app_deploy_approvals" USING btree ("run_id");