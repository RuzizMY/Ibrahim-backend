-- docs/CONNECT_APPS.md §3 — a git connection made by installing the deployment's
-- GitHub App. `auth_type = 'app'` holds no token in the vault: every call mints a
-- one-hour installation token from the App's private key. `installation_id` is how
-- the App's webhook finds the connection, and the partial unique index is the rule
-- "one installation belongs to one workspace" — a second workspace cannot attach
-- an installation somebody else connected. Additive: every existing row keeps its
-- auth type and a null installation id.
ALTER TYPE "ibrahim"."git_auth_type" ADD VALUE IF NOT EXISTS 'app';
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "ibrahim"."git_connections" ADD COLUMN IF NOT EXISTS "installation_id" bigint;
--> statement-breakpoint
-- check-migrations: allow index-not-concurrent
-- git_connections holds a handful of rows per workspace; a plain build is instant.
CREATE UNIQUE INDEX IF NOT EXISTS "git_connections_installation_idx" ON "ibrahim"."git_connections" USING btree ("installation_id") WHERE "installation_id" IS NOT NULL;
