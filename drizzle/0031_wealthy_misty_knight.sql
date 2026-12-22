CREATE TABLE "ibrahim"."assistant_tool_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"message_id" uuid,
	"name" text NOT NULL,
	"input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"output" jsonb,
	"status" text DEFAULT 'running' NOT NULL,
	"risk" text DEFAULT 'read' NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "assistant_tool_calls_session_started_idx" ON "ibrahim"."assistant_tool_calls" USING btree ("session_id","started_at");--> statement-breakpoint
CREATE INDEX "assistant_tool_calls_message_idx" ON "ibrahim"."assistant_tool_calls" USING btree ("message_id");