-- KUBERNETES.md §9 — Helm chart repositories (workspace catalog). Purely additive.
CREATE TABLE IF NOT EXISTS "ibrahim"."helm_repositories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "helm_repositories_ws_name_idx" ON "ibrahim"."helm_repositories" USING btree ("workspace_id","name");
