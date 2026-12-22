CREATE TABLE "ibrahim"."api_environments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"values" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."mock_servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"routes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mock_servers_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."api_collections" ADD COLUMN "variables" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."api_collections" ADD COLUMN "share" jsonb;--> statement-breakpoint
CREATE INDEX "api_environments_ws_created_idx" ON "ibrahim"."api_environments" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "mock_servers_ws_created_idx" ON "ibrahim"."mock_servers" USING btree ("workspace_id","created_at");