CREATE TABLE "ibrahim"."assistant_context_sources" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'filesystem' NOT NULL,
	"source" text DEFAULT 'repo' NOT NULL,
	"memory_tier" text DEFAULT 'semantic' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_indexed_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "assistant_context_sources_ws_enabled_idx" ON "ibrahim"."assistant_context_sources" USING btree ("workspace_id","enabled");
--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_context_sources_ws_name_idx" ON "ibrahim"."assistant_context_sources" USING btree ("workspace_id","name");
