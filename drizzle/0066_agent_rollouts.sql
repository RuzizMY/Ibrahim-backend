-- DATADOG_IMPLT_2 O5 — agent upgrades with staged rollout.
--
-- `agent_rollouts` is one staged upgrade of a workspace's Fleet Agents to one release. The
-- release's manifest and its signature are SNAPSHOTTED onto the row when an admin starts
-- the rollout: every later stage ships exactly what was approved, and a manifest replaced
-- in object storage afterwards cannot change it. At most one rollout per workspace is
-- running or paused (partial unique index) — two would race each other for the same nodes.
--
-- `agent_rollout_nodes` is the per-node ledger, assigned to a stage at creation. `skipped`
-- is a node the rollout will not touch (offline when its stage came, or its policy does not
-- allow `agent-upgrade`) and says why in `error`, rather than silently leaving it behind.
--
-- `upgrading` on `infra_node_status` marks a node between the upgrade command and its first
-- heartbeat on the new version. Nothing existing changes meaning.
ALTER TYPE "ibrahim"."infra_node_status" ADD VALUE IF NOT EXISTS 'upgrading';
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "ibrahim"."agent_rollout_status" AS ENUM('running', 'paused', 'completed', 'failed', 'cancelled');
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "ibrahim"."agent_rollout_node_status" AS ENUM('pending', 'upgrading', 'applied', 'failed', 'rolled_back', 'skipped');
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."agent_rollouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"target_version" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"manifest_signature" text NOT NULL,
	"stages" jsonb DEFAULT '[5,25,50,100]'::jsonb NOT NULL,
	"soak_minutes" integer DEFAULT 10 NOT NULL,
	"max_failures" integer DEFAULT 0 NOT NULL,
	"upgrade_timeout_seconds" integer DEFAULT 300 NOT NULL,
	"status" "ibrahim"."agent_rollout_status" DEFAULT 'running' NOT NULL,
	"current_stage" integer DEFAULT 0 NOT NULL,
	"status_reason" text,
	"created_by" uuid,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_rollouts_ws_created_idx" ON "ibrahim"."agent_rollouts" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_rollouts_ws_active_idx" ON "ibrahim"."agent_rollouts" USING btree ("workspace_id") WHERE "status" in ('running', 'paused');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."agent_rollout_nodes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rollout_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"from_version" text,
	"stage" integer NOT NULL,
	"status" "ibrahim"."agent_rollout_node_status" DEFAULT 'pending' NOT NULL,
	"command_id" uuid,
	"error" text,
	"started_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_rollout_nodes_rollout_node_idx" ON "ibrahim"."agent_rollout_nodes" USING btree ("rollout_id","node_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_rollout_nodes_node_idx" ON "ibrahim"."agent_rollout_nodes" USING btree ("node_id","updated_at");
