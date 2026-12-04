-- docs/BARE_HOST.md BK — backups of host databases and files to the customer's own
-- S3-compatible storage. The storage key lives in the vault (owner type
-- `backup_destination`), never in these tables and never on a host: the plane mints
-- presigned part URLs and the agent streams the dump into them.
CREATE TABLE IF NOT EXISTS "ibrahim"."backup_destinations" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "name" text NOT NULL,
  "provider" text DEFAULT 's3' NOT NULL,
  "endpoint" text,
  "bucket" text NOT NULL,
  "prefix" text DEFAULT '' NOT NULL,
  "region" text DEFAULT 'us-east-1' NOT NULL,
  "force_path_style" boolean DEFAULT false NOT NULL,
  "last_test" jsonb,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "backup_destinations_ws_name_idx" ON "ibrahim"."backup_destinations" ("workspace_id", "name");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."backup_policies" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "node_id" uuid NOT NULL,
  "destination_id" uuid NOT NULL,
  "name" text NOT NULL,
  "kind" text NOT NULL,
  "target" jsonb NOT NULL,
  "cron" text NOT NULL,
  "keep_last" integer,
  "keep_days" integer,
  "encrypt_to" text,
  "enabled" boolean DEFAULT true NOT NULL,
  "next_run_at" timestamp with time zone,
  "last_success_at" timestamp with time zone,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "backup_policies_node_name_idx" ON "ibrahim"."backup_policies" ("node_id", "name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "backup_policies_due_idx" ON "ibrahim"."backup_policies" ("enabled", "next_run_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."backup_runs" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "policy_id" uuid NOT NULL,
  "node_id" uuid NOT NULL,
  "destination_id" uuid NOT NULL,
  "kind" text NOT NULL,
  "target" jsonb NOT NULL,
  "trigger" text DEFAULT 'schedule' NOT NULL,
  "status" text DEFAULT 'running' NOT NULL,
  "object_key" text NOT NULL,
  "upload_id" text,
  "command_id" uuid,
  "size_bytes" bigint,
  "sha256" text,
  "encrypted" boolean DEFAULT false NOT NULL,
  "format" text,
  "error" text,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  "duration_ms" integer,
  "requested_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "backup_runs_policy_idx" ON "ibrahim"."backup_runs" ("policy_id", "started_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "backup_runs_status_idx" ON "ibrahim"."backup_runs" ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."backup_restores" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "run_id" uuid NOT NULL,
  "node_id" uuid NOT NULL,
  "kind" text NOT NULL,
  "status" text NOT NULL,
  "requested_by" uuid NOT NULL,
  "approved_by" uuid,
  "command_id" uuid,
  "swap_command_id" uuid,
  "into" jsonb,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "backup_restores_run_idx" ON "ibrahim"."backup_restores" ("run_id");
