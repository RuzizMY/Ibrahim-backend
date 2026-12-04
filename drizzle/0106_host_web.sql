-- docs/BARE_HOST.md W1 + W2 — the web server a Fleet Agent host runs, and the sites on it.
--
-- `host_web`: one row per node that Ibrahim manages a web server on. `server` is the one
-- that owns 80/443 (nginx in W1; apache/traefik/caddy in W3).
-- `host_sites`: what the operator asked for — name, hostnames, kind (static · proxy ·
-- redirect · php), its typed spec and options. The agent renders the files from these;
-- nothing here is config text. `applied_hash` is the hash of the params last applied, so
-- a row whose hash differs from what it would send now reads as "not applied".
-- What is installed, and whether nginx is up, is NOT stored: it is read from web-status.
CREATE TABLE IF NOT EXISTS "ibrahim"."host_web" (
  "node_id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "server" text NOT NULL,
  "settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."host_sites" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "node_id" uuid NOT NULL,
  "name" text NOT NULL,
  "hosts" text[] DEFAULT '{}'::text[] NOT NULL,
  "kind" text NOT NULL,
  "spec" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "options" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "tls" jsonb,
  "app_id" uuid,
  "applied_hash" text,
  "status" text DEFAULT 'pending' NOT NULL,
  "last_error" text,
  "applied_at" timestamp with time zone,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "host_sites_node_name_idx" ON "ibrahim"."host_sites" ("node_id", "name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_sites_workspace_idx" ON "ibrahim"."host_sites" ("workspace_id");
