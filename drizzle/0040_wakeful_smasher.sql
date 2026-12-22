CREATE TABLE "ibrahim"."support_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"evidence_retention_days" integer DEFAULT 0 NOT NULL,
	"closed_case_retention_days" integer DEFAULT 0 NOT NULL,
	"require_webhook_signature" boolean DEFAULT false NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."support_case_evidence" ADD COLUMN "payload_key" text;