-- DATADOG_IMPLT_2 O4 — alert transitions, the warning stage, composite monitors, incidents.
--
-- `alert_transitions` is append-only: one row per change of a rule's evaluation status
-- (ok · warning · pending · firing), written by the evaluator after the state write.
--
-- `warn` is a new notification kind for a rule crossing its warning threshold. A warning
-- never creates an alert, so a `warn` delivery row has no `alert_id` — the column is made
-- nullable and `rule_id` added so the row still names its rule. Every existing row keeps
-- its alert id; nothing changes meaning.
--
-- The warning threshold, composite conditions and `openIncident` live in the shipped
-- `alert_rules.condition` jsonb, and the open incident pointer in `eval_state` — no column.
-- Incidents are `support_cases` of type `incident` (D10), so there is no incidents table.
ALTER TYPE "ibrahim"."alert_notification_kind" ADD VALUE IF NOT EXISTS 'warn';
--> statement-breakpoint
ALTER TABLE "ibrahim"."alert_notifications" ALTER COLUMN "alert_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."alert_notifications" ADD COLUMN IF NOT EXISTS "rule_id" uuid;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."alert_transitions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"alert_id" uuid,
	"from" text NOT NULL,
	"to" text NOT NULL,
	"value" double precision,
	"threshold" double precision,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "alert_transitions_rule_at_idx" ON "ibrahim"."alert_transitions" USING btree ("rule_id","at");
