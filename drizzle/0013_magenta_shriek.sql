CREATE TYPE "ibrahim"."k8s_cluster_status" AS ENUM('unknown', 'connected', 'degraded', 'error');--> statement-breakpoint
CREATE TABLE "ibrahim"."k8s_cluster_health" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"cluster_id" uuid NOT NULL,
	"status" "ibrahim"."k8s_cluster_status" DEFAULT 'unknown' NOT NULL,
	"version" text,
	"node_count" integer DEFAULT 0 NOT NULL,
	"node_ready" integer DEFAULT 0 NOT NULL,
	"node_not_ready" integer DEFAULT 0 NOT NULL,
	"namespace_count" integer DEFAULT 0 NOT NULL,
	"pod_count" integer DEFAULT 0 NOT NULL,
	"pod_running" integer DEFAULT 0 NOT NULL,
	"pod_pending" integer DEFAULT 0 NOT NULL,
	"pod_failed" integer DEFAULT 0 NOT NULL,
	"node_versions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capacity" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"api_latency_ms" real,
	"error" text,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."k8s_clusters" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text DEFAULT 'other' NOT NULL,
	"region" text DEFAULT '' NOT NULL,
	"distribution" text DEFAULT 'vanilla' NOT NULL,
	"version" text,
	"status" "ibrahim"."k8s_cluster_status" DEFAULT 'unknown' NOT NULL,
	"connection" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"deploy_target_id" uuid,
	"cloud_account_id" uuid,
	"cloud_resource_id" text,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."k8s_resource_cache" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"cluster_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"api_version" text DEFAULT '' NOT NULL,
	"namespace" text DEFAULT '' NOT NULL,
	"name" text NOT NULL,
	"uid" text DEFAULT '' NOT NULL,
	"resource_version" text DEFAULT '' NOT NULL,
	"status" text DEFAULT '' NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "k8s_cluster_health_cluster_checked_idx" ON "ibrahim"."k8s_cluster_health" USING btree ("cluster_id","checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "k8s_clusters_ws_name_idx" ON "ibrahim"."k8s_clusters" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE INDEX "k8s_clusters_ws_created_idx" ON "ibrahim"."k8s_clusters" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "k8s_resource_cache_identity_idx" ON "ibrahim"."k8s_resource_cache" USING btree ("cluster_id","kind","namespace","name");--> statement-breakpoint
CREATE INDEX "k8s_resource_cache_ws_kind_idx" ON "ibrahim"."k8s_resource_cache" USING btree ("workspace_id","kind","name");--> statement-breakpoint
CREATE INDEX "k8s_resource_cache_cluster_seen_idx" ON "ibrahim"."k8s_resource_cache" USING btree ("cluster_id","seen_at");