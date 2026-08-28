CREATE TABLE "ibrahim"."support_portal_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"brand_name" text DEFAULT '' NOT NULL,
	"brand_color" text DEFAULT '' NOT NULL,
	"welcome_message" text DEFAULT '' NOT NULL,
	"allow_case_creation" boolean DEFAULT true NOT NULL,
	"show_tasks" boolean DEFAULT false NOT NULL,
	"knowledge_enabled" boolean DEFAULT true NOT NULL,
	"login_channel_id" uuid,
	"link_ttl_minutes" integer DEFAULT 30 NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_portal_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"contact_id" uuid,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"requested_ip" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."support_case_links" ADD COLUMN "data" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "support_portal_tokens_hash_idx" ON "ibrahim"."support_portal_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "support_portal_tokens_ws_email_idx" ON "ibrahim"."support_portal_tokens" USING btree ("workspace_id","email","created_at");--> statement-breakpoint
-- PLAN_10 Phase 6: the unique index below is new, and the shipped POST /links
-- route allowed the same target to be linked twice. Collapse existing duplicates
-- onto the oldest row before the index is built, or the migration fails on any
-- workspace that ever double-linked a case.
DELETE FROM "ibrahim"."support_case_links" a
USING "ibrahim"."support_case_links" b
WHERE a."case_id" = b."case_id"
  AND a."target_type" = b."target_type"
  AND a."target_id" = b."target_id"
  AND (a."created_at", a."id") > (b."created_at", b."id");--> statement-breakpoint
CREATE UNIQUE INDEX "support_case_links_case_target_idx" ON "ibrahim"."support_case_links" USING btree ("case_id","target_type","target_id");