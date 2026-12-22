CREATE TABLE "ibrahim"."support_case_evidence" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"kind" text DEFAULT 'browser_report' NOT NULL,
	"source" text DEFAULT 'api' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reporter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"screenshot_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "support_case_evidence_case_created_idx" ON "ibrahim"."support_case_evidence" USING btree ("case_id","created_at");