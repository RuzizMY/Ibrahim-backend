CREATE TABLE "ibrahim"."assistant_action_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"tool_call_id" uuid,
	"tool" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"risk" text DEFAULT 'write' NOT NULL,
	"proposed_input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"error" text,
	"reason" text,
	"created_by" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "assistant_action_requests_ws_status_idx" ON "ibrahim"."assistant_action_requests" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "assistant_action_requests_session_idx" ON "ibrahim"."assistant_action_requests" USING btree ("session_id");