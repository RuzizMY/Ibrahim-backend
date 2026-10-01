-- KUBERNETES.md §11 — cluster blueprints (what every assigned cluster should run). Purely additive.
CREATE TABLE IF NOT EXISTS "ibrahim"."k8s_blueprints" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "k8s_blueprints_ws_name_idx" ON "ibrahim"."k8s_blueprints" USING btree ("workspace_id","name");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."k8s_blueprint_clusters" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"blueprint_id" uuid NOT NULL,
	"cluster_id" uuid NOT NULL,
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "k8s_blueprint_clusters_identity_idx" ON "ibrahim"."k8s_blueprint_clusters" USING btree ("blueprint_id","cluster_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "k8s_blueprint_clusters_cluster_idx" ON "ibrahim"."k8s_blueprint_clusters" USING btree ("cluster_id");
