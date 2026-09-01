CREATE TYPE "ibrahim"."dashboard_version_status" AS ENUM('draft', 'published', 'archived');--> statement-breakpoint
CREATE TABLE "ibrahim"."dashboard_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dashboard_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" "ibrahim"."dashboard_version_status" DEFAULT 'draft' NOT NULL,
	"definition" jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."dashboards" ADD COLUMN "published_version" integer;--> statement-breakpoint
CREATE INDEX "dashboard_versions_dashboard_idx" ON "ibrahim"."dashboard_versions" USING btree ("dashboard_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dashboard_versions_number_idx" ON "ibrahim"."dashboard_versions" USING btree ("dashboard_id","version");