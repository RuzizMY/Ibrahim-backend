CREATE TYPE "ibrahim"."dashboard_access" AS ENUM('view', 'edit', 'admin');--> statement-breakpoint
CREATE TYPE "ibrahim"."dashboard_subject_type" AS ENUM('user', 'workspace');--> statement-breakpoint
CREATE TABLE "ibrahim"."dashboard_embeds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dashboard_id" uuid NOT NULL,
	"name" text NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."dashboard_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dashboard_id" uuid NOT NULL,
	"subject_type" "ibrahim"."dashboard_subject_type" NOT NULL,
	"subject_id" uuid NOT NULL,
	"access" "ibrahim"."dashboard_access" NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "dashboard_embeds_dashboard_idx" ON "ibrahim"."dashboard_embeds" USING btree ("dashboard_id");--> statement-breakpoint
CREATE INDEX "dashboard_grants_dashboard_idx" ON "ibrahim"."dashboard_grants" USING btree ("dashboard_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dashboard_grants_subject_idx" ON "ibrahim"."dashboard_grants" USING btree ("dashboard_id","subject_type","subject_id");