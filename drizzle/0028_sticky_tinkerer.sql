CREATE TABLE "ibrahim"."infra_fleet_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"role_tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"environment" text,
	"max_uses" integer,
	"uses" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."infra_nodes" ADD COLUMN "fleet_token_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_fleet_tokens_hash_idx" ON "ibrahim"."infra_fleet_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "infra_fleet_tokens_ws_created_idx" ON "ibrahim"."infra_fleet_tokens" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "infra_nodes_fleet_host_idx" ON "ibrahim"."infra_nodes" USING btree ("workspace_id","fleet_token_id","name");