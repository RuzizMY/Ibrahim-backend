-- docs/BARE_HOST.md W4 — processes (a command as a systemd unit) and per-site custom
-- directives (snippets). Both are free text that becomes code or config on a host, so
-- each carries an APPROVAL: who approved, when, and the hash of exactly what they saw.
-- An edit that changes the hash leaves the old approval in place but no longer matching,
-- which is how "editing revokes the approval" is read: approval.hash <> current hash.
CREATE TABLE IF NOT EXISTS "ibrahim"."host_processes" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "node_id" uuid NOT NULL,
  "name" text NOT NULL,
  "user" text,
  "cwd" text NOT NULL,
  "command" text NOT NULL,
  "env" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "approval" jsonb,
  "applied_hash" text,
  "status" text DEFAULT 'draft' NOT NULL,
  "last_error" text,
  "applied_at" timestamp with time zone,
  "created_by" uuid,
  "updated_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "host_processes_node_name_idx" ON "ibrahim"."host_processes" ("node_id", "name");
--> statement-breakpoint
ALTER TABLE "ibrahim"."host_sites" ADD COLUMN IF NOT EXISTS "snippet" text;
--> statement-breakpoint
ALTER TABLE "ibrahim"."host_sites" ADD COLUMN IF NOT EXISTS "snippet_by" uuid;
--> statement-breakpoint
ALTER TABLE "ibrahim"."host_sites" ADD COLUMN IF NOT EXISTS "snippet_approval" jsonb;
--> statement-breakpoint
ALTER TABLE "ibrahim"."host_sites" ADD COLUMN IF NOT EXISTS "snippet_applied_hash" text;
