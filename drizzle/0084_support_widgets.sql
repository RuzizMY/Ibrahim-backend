-- Support widgets: a configured floating button with a "my requests" list and
-- suggestions (a labelled form that starts one workflow). Additive: a page that
-- embeds the SDK with no widgetId behaves exactly as before.
CREATE TABLE IF NOT EXISTS "ibrahim"."support_widgets" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "name" text NOT NULL,
  "application_id" uuid,
  "enabled" boolean DEFAULT true NOT NULL,
  "suggestions" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "support_widgets_ws_created_idx" ON "ibrahim"."support_widgets" ("workspace_id", "created_at");
--> statement-breakpoint
-- The reporter's id in the embedder's system, written only when the widget's
-- identity signature verified it. Null on every existing case.
ALTER TABLE "ibrahim"."support_cases" ADD COLUMN IF NOT EXISTS "reporter_external_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "support_cases_ws_reporter_idx" ON "ibrahim"."support_cases" ("workspace_id", "reporter_external_id", "created_at") WHERE "reporter_external_id" IS NOT NULL;
