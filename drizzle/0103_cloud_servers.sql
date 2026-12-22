-- docs/BARE_HOST.md B0 — ported from the public edition (its 0092 node columns + 0097 cloud_servers),
-- so both editions carry the same shape. Servers Ibrahim creates in the customer's own cloud account.
--
-- `join_token_expires_at`: the onboarding token is short-lived as well as single-use. NULL
-- keeps every join token minted before this (and by `POST /infra/nodes`) exactly as it was.
-- `onboarding`: what to do once this node's agent enrolls. NULL on every node enrolled the old way.
-- `public_address`: the address the agent enrolled from. NULL until a node enrolls after this.
ALTER TABLE "ibrahim"."infra_nodes" ADD COLUMN IF NOT EXISTS "join_token_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "ibrahim"."infra_nodes" ADD COLUMN IF NOT EXISTS "onboarding" jsonb;
--> statement-breakpoint
ALTER TABLE "ibrahim"."infra_nodes" ADD COLUMN IF NOT EXISTS "public_address" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."cloud_servers" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "cloud_account_id" uuid NOT NULL,
  "application_id" uuid,
  "environment_id" uuid,
  "report_id" uuid,
  "provider" text NOT NULL,
  "region" text NOT NULL,
  "instance_type" text NOT NULL,
  "name" text NOT NULL,
  "status" text NOT NULL,
  "price_id" text,
  "monthly_usd" double precision,
  "instance_id" text,
  "security_group_id" text,
  "public_ip" text,
  "node_id" uuid,
  "preflight" jsonb,
  "approval" jsonb,
  "error" text,
  "schedule" jsonb,
  "requested_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_servers_ws_created_idx" ON "ibrahim"."cloud_servers" ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_servers_ws_app_idx" ON "ibrahim"."cloud_servers" ("workspace_id", "application_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_servers_instance_idx" ON "ibrahim"."cloud_servers" ("cloud_account_id", "instance_id");
