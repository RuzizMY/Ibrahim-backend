CREATE TABLE "ibrahim"."support_channels" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"source_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"webhook_token" text NOT NULL,
	"last_event_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"customer_id" uuid,
	"external_id" text NOT NULL,
	"address" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_inbound_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."support_case_messages" ADD COLUMN "channel_id" uuid;--> statement-breakpoint
ALTER TABLE "ibrahim"."support_case_messages" ADD COLUMN "external_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "support_channels_token_idx" ON "ibrahim"."support_channels" USING btree ("webhook_token");--> statement-breakpoint
CREATE INDEX "support_channels_ws_created_idx" ON "ibrahim"."support_channels" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "support_conversations_channel_external_idx" ON "ibrahim"."support_conversations" USING btree ("channel_id","external_id");--> statement-breakpoint
CREATE INDEX "support_conversations_case_idx" ON "ibrahim"."support_conversations" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE INDEX "support_conversations_ws_idx" ON "ibrahim"."support_conversations" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "support_case_messages_channel_external_idx" ON "ibrahim"."support_case_messages" USING btree ("channel_id","external_id") WHERE "ibrahim"."support_case_messages"."external_id" is not null;