CREATE TYPE "ibrahim"."cloud_account_status" AS ENUM('connected', 'error', 'unknown');--> statement-breakpoint
CREATE TABLE "ibrahim"."cloud_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "ibrahim"."cloud_account_status" DEFAULT 'unknown' NOT NULL,
	"status_message" text,
	"last_checked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cloud_accounts_ws_created_idx" ON "ibrahim"."cloud_accounts" USING btree ("workspace_id","created_at");