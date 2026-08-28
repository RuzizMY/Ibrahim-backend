CREATE SCHEMA IF NOT EXISTS "ibrahim";
--> statement-breakpoint
CREATE TYPE "ibrahim"."alert_notification_kind" AS ENUM('fire', 'escalate', 'resolve');--> statement-breakpoint
CREATE TYPE "ibrahim"."alert_notification_status" AS ENUM('sent', 'failed');--> statement-breakpoint
CREATE TYPE "ibrahim"."alert_severity" AS ENUM('critical', 'warning', 'info');--> statement-breakpoint
CREATE TYPE "ibrahim"."alert_status" AS ENUM('active', 'acknowledged', 'resolved');--> statement-breakpoint
CREATE TYPE "ibrahim"."endpoint_environment" AS ENUM('production', 'staging');--> statement-breakpoint
CREATE TYPE "ibrahim"."endpoint_status" AS ENUM('not-deployed', 'deploying', 'deployed');--> statement-breakpoint
CREATE TYPE "ibrahim"."app_install_status" AS ENUM('installing', 'installed', 'failed', 'removed');--> statement-breakpoint
CREATE TYPE "ibrahim"."workspace_role" AS ENUM('owner', 'admin', 'editor', 'viewer');--> statement-breakpoint
CREATE TYPE "ibrahim"."viz_compare" AS ENUM('overlay', 'side-by-side', 'normalized');--> statement-breakpoint
CREATE TYPE "ibrahim"."viz_query_mode" AS ENUM('dataset', 'custom');--> statement-breakpoint
CREATE TYPE "ibrahim"."viz_type" AS ENUM('line', 'area', 'bar', 'stacked-bar', 'pie', 'donut', 'scatter', 'radar', 'radial', 'treemap', 'funnel', 'heatmap', 'graph');--> statement-breakpoint
CREATE TYPE "ibrahim"."data_source_status" AS ENUM('connected', 'error', 'unknown');--> statement-breakpoint
CREATE TYPE "ibrahim"."deploy_environment" AS ENUM('dev', 'staging', 'production');--> statement-breakpoint
CREATE TYPE "ibrahim"."deploy_strategy" AS ENUM('rolling', 'blue_green', 'canary');--> statement-breakpoint
CREATE TYPE "ibrahim"."deploy_target_type" AS ENUM('kubernetes', 'docker_swarm', 'ssh', 'vercel', 'railway');--> statement-breakpoint
CREATE TYPE "ibrahim"."deployment_status" AS ENUM('pending', 'in_progress', 'healthy', 'unhealthy', 'rolled_back', 'failed');--> statement-breakpoint
CREATE TYPE "ibrahim"."secret_group_scope" AS ENUM('workspace', 'project', 'service');--> statement-breakpoint
CREATE TYPE "ibrahim"."infra_node_status" AS ENUM('online', 'offline', 'degraded');--> statement-breakpoint
CREATE TYPE "ibrahim"."model_status" AS ENUM('deploying', 'ready', 'error');--> statement-breakpoint
CREATE TYPE "ibrahim"."observe_env" AS ENUM('production', 'staging');--> statement-breakpoint
CREATE TYPE "ibrahim"."observe_scrape_status" AS ENUM('ok', 'failing');--> statement-breakpoint
CREATE TYPE "ibrahim"."observe_status" AS ENUM('healthy', 'degraded', 'critical');--> statement-breakpoint
CREATE TYPE "ibrahim"."domain_status" AS ENUM('active', 'pending', 'error');--> statement-breakpoint
CREATE TYPE "ibrahim"."firewall_action" AS ENUM('block', 'allow', 'challenge');--> statement-breakpoint
CREATE TYPE "ibrahim"."firewall_match_type" AS ENUM('ip', 'country', 'path', 'ua');--> statement-breakpoint
CREATE TYPE "ibrahim"."git_auth_type" AS ENUM('oauth', 'pat');--> statement-breakpoint
CREATE TYPE "ibrahim"."git_provider" AS ENUM('github', 'gitlab', 'bitbucket');--> statement-breakpoint
CREATE TYPE "ibrahim"."pipeline_run_status" AS ENUM('queued', 'building', 'ready', 'error', 'canceled');--> statement-breakpoint
CREATE TYPE "ibrahim"."pipeline_run_trigger" AS ENUM('push', 'pr', 'tag', 'manual', 'schedule');--> statement-breakpoint
CREATE TYPE "ibrahim"."ssl_status" AS ENUM('issued', 'pending', 'failed');--> statement-breakpoint
CREATE TYPE "ibrahim"."saved_search_query_language" AS ENUM('kql', 'lucene', 'dsl');--> statement-breakpoint
CREATE TYPE "ibrahim"."machine_history_kind" AS ENUM('created', 'transitioned', 'ignored');--> statement-breakpoint
CREATE TYPE "ibrahim"."machine_instance_status" AS ENUM('running', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "ibrahim"."machine_status" AS ENUM('active', 'paused');--> statement-breakpoint
CREATE TYPE "ibrahim"."workflow_run_status" AS ENUM('queued', 'running', 'success', 'error', 'skipped', 'canceled');--> statement-breakpoint
CREATE TYPE "ibrahim"."workflow_run_trigger" AS ENUM('schedule', 'interval', 'webhook', 'alert', 'manual', 'dry_run');--> statement-breakpoint
CREATE TYPE "ibrahim"."workflow_status" AS ENUM('active', 'paused');--> statement-breakpoint
CREATE TABLE "ibrahim"."alert_notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"alert_id" uuid NOT NULL,
	"channel_source_id" uuid NOT NULL,
	"kind" "ibrahim"."alert_notification_kind" NOT NULL,
	"status" "ibrahim"."alert_notification_status" NOT NULL,
	"error" text,
	"attempt" integer DEFAULT 1 NOT NULL,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."alert_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"severity" "ibrahim"."alert_severity" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"condition" jsonb NOT NULL,
	"channels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"escalation" jsonb,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auto_resolve" boolean DEFAULT true NOT NULL,
	"eval_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rule_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"status" "ibrahim"."alert_status" DEFAULT 'active' NOT NULL,
	"severity" "ibrahim"."alert_severity" NOT NULL,
	"value" double precision NOT NULL,
	"threshold" double precision NOT NULL,
	"triggered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" uuid,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"silenced_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."api_collections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."deployed_endpoints" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"request_ref" jsonb,
	"path" text NOT NULL,
	"method" text NOT NULL,
	"source" jsonb NOT NULL,
	"auth" jsonb NOT NULL,
	"cache" jsonb NOT NULL,
	"cors" jsonb NOT NULL,
	"environment" "ibrahim"."endpoint_environment" DEFAULT 'production' NOT NULL,
	"status" "ibrahim"."endpoint_status" DEFAULT 'not-deployed' NOT NULL,
	"rate_limit_rps" integer DEFAULT 100 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."app_installs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" text NOT NULL,
	"app_version" integer NOT NULL,
	"data_source_id" uuid NOT NULL,
	"schema_name" text NOT NULL,
	"status" "ibrahim"."app_install_status" DEFAULT 'installing' NOT NULL,
	"error" text,
	"catalog" jsonb NOT NULL,
	"installed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."api_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."audit_logs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"actor_id" uuid,
	"action" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text,
	"metadata" jsonb,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."oauth_accounts" (
	"provider" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_accounts_provider_provider_user_id_pk" PRIMARY KEY("provider","provider_user_id")
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"password_hash" text,
	"name" text NOT NULL,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."workspace_members" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "ibrahim"."workspace_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_members_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."workspaces" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."dashboards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tags" text[] DEFAULT '{}' NOT NULL,
	"variables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"panels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refresh_interval" integer,
	"time_range" jsonb DEFAULT '{"type":"relative","value":"24h"}'::jsonb NOT NULL,
	"share_token" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."datasets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"label" text NOT NULL,
	"source_id" uuid NOT NULL,
	"query" text NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cache" jsonb,
	"refreshed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."visualizations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"type" "ibrahim"."viz_type" NOT NULL,
	"query_mode" "ibrahim"."viz_query_mode" NOT NULL,
	"dataset_id" uuid,
	"source_id" uuid,
	"custom_query" text,
	"x_key" text DEFAULT '' NOT NULL,
	"series_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"compare" "ibrahim"."viz_compare" DEFAULT 'overlay' NOT NULL,
	"graph" jsonb,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."data_sources" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"category" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "ibrahim"."data_source_status" DEFAULT 'unknown' NOT NULL,
	"status_message" text,
	"last_checked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."secrets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"key" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."deploy_targets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"type" "ibrahim"."deploy_target_type" NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."deployments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"environment" "ibrahim"."deploy_environment" NOT NULL,
	"version" text NOT NULL,
	"commit_sha" text DEFAULT '' NOT NULL,
	"status" "ibrahim"."deployment_status" DEFAULT 'pending' NOT NULL,
	"strategy" "ibrahim"."deploy_strategy" NOT NULL,
	"triggered_by" jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"log_ref" text,
	"error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."env_vars" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"environment" "ibrahim"."deploy_environment" NOT NULL,
	"key" text NOT NULL,
	"value" text,
	"is_secret" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."secret_groups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scope" "ibrahim"."secret_group_scope" NOT NULL,
	"project_id" uuid,
	"service_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."services_deploy" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"project_id" uuid,
	"target_id" uuid NOT NULL,
	"strategy" "ibrahim"."deploy_strategy" DEFAULT 'rolling' NOT NULL,
	"canary" jsonb,
	"health_check" jsonb,
	"deploy_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auto_rollback" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."infra_nodes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"role_tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"agent_version" text,
	"status" "ibrahim"."infra_node_status" DEFAULT 'offline' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"cloud" jsonb,
	"ssh" jsonb,
	"containers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"join_token_hash" text,
	"agent_token_hash" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."model_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"model_id" uuid NOT NULL,
	"version" text NOT NULL,
	"source" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."models" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"task" text,
	"version" text DEFAULT '1' NOT NULL,
	"source" jsonb NOT NULL,
	"inputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"outputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"api_enabled" boolean DEFAULT false NOT NULL,
	"status" "ibrahim"."model_status" DEFAULT 'deploying' NOT NULL,
	"rate_limit_rps" integer DEFAULT 100 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."monitored_services" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"env" "ibrahim"."observe_env" NOT NULL,
	"team" text,
	"scrape" jsonb NOT NULL,
	"slo" jsonb NOT NULL,
	"retention_days" integer DEFAULT 30 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"computed_status" "ibrahim"."observe_status" DEFAULT 'healthy' NOT NULL,
	"last_scrape_status" "ibrahim"."observe_scrape_status",
	"last_scrape_at" timestamp with time zone,
	"last_scrape_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."analytics_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"visitor_id" text NOT NULL,
	"path" text NOT NULL,
	"referrer" text,
	"device" text,
	"browser" text,
	"country" text
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."domains" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"branch" text DEFAULT 'main' NOT NULL,
	"status" "ibrahim"."domain_status" DEFAULT 'pending' NOT NULL,
	"ssl_status" "ibrahim"."ssl_status" DEFAULT 'pending' NOT NULL,
	"verification_record" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."firewall_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"match_type" "ibrahim"."firewall_match_type" NOT NULL,
	"match_value" text NOT NULL,
	"action" "ibrahim"."firewall_action" NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"hits" bigint DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."git_connections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider" "ibrahim"."git_provider" NOT NULL,
	"auth_type" "ibrahim"."git_auth_type" NOT NULL,
	"account_login" text NOT NULL,
	"scopes" text[] DEFAULT '{}' NOT NULL,
	"base_url" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."pipeline_runs" (
	"id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"trigger" "ibrahim"."pipeline_run_trigger" NOT NULL,
	"commit" jsonb,
	"status" "ibrahim"."pipeline_run_status" DEFAULT 'queued' NOT NULL,
	"jobs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"artifact_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"log_ref" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pipeline_runs_id_created_at_pk" PRIMARY KEY("id","created_at")
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"git_connection_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"framework" text,
	"pipeline_source" jsonb NOT NULL,
	"branch_rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"team" text,
	"webhook_token" text NOT NULL,
	"provider_webhook_id" text,
	"concurrency_limit" integer DEFAULT 1 NOT NULL,
	"auto_cancel_superseded" boolean DEFAULT true NOT NULL,
	"last_run_number" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."egress_allowlist" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"host" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."saved_searches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"source_id" uuid NOT NULL,
	"index_pattern" text NOT NULL,
	"query_language" "ibrahim"."saved_search_query_language" NOT NULL,
	"query_text" text DEFAULT '' NOT NULL,
	"filters" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"time_field" text NOT NULL,
	"time_range" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."machine_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"instance_id" uuid NOT NULL,
	"machine_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" "ibrahim"."machine_history_kind" NOT NULL,
	"from_state" text,
	"to_state" text,
	"event" text NOT NULL,
	"payload" jsonb,
	"transition_id" text,
	"conditions_evaluated" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"actions_result" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."machine_instances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"machine_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"business_key" text NOT NULL,
	"current_state" text NOT NULL,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "ibrahim"."machine_instance_status" DEFAULT 'running' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."state_machines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"definition" jsonb NOT NULL,
	"layout" jsonb,
	"status" "ibrahim"."machine_status" DEFAULT 'active' NOT NULL,
	"webhook_token" text NOT NULL,
	"webhook_token_hash" text NOT NULL,
	"auto_create_instances" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."workflow_runs" (
	"id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"status" "ibrahim"."workflow_run_status" DEFAULT 'queued' NOT NULL,
	"trigger" "ibrahim"."workflow_run_trigger" NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"output" jsonb,
	"output_ref" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_runs_id_created_at_pk" PRIMARY KEY("id","created_at")
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."workflows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" "ibrahim"."workflow_status" DEFAULT 'active' NOT NULL,
	"trigger" jsonb NOT NULL,
	"webhook_token_hash" text,
	"source" jsonb NOT NULL,
	"transform" jsonb,
	"action" jsonb NOT NULL,
	"graph" jsonb,
	"concurrency" jsonb DEFAULT '{"policy":"allow","max":1}'::jsonb NOT NULL,
	"retries" integer DEFAULT 0 NOT NULL,
	"backoff_seconds" integer DEFAULT 60 NOT NULL,
	"dry_run_default" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."api_tokens" ADD CONSTRAINT "api_tokens_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "ibrahim"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ibrahim"."api_tokens" ADD CONSTRAINT "api_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "ibrahim"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ibrahim"."oauth_accounts" ADD CONSTRAINT "oauth_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "ibrahim"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ibrahim"."workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "ibrahim"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ibrahim"."workspace_members" ADD CONSTRAINT "workspace_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "ibrahim"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_notifications_alert_idx" ON "ibrahim"."alert_notifications" USING btree ("alert_id","attempted_at");--> statement-breakpoint
CREATE INDEX "alert_rules_ws_created_idx" ON "ibrahim"."alert_rules" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "alerts_ws_created_idx" ON "ibrahim"."alerts" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "alerts_rule_created_idx" ON "ibrahim"."alerts" USING btree ("rule_id","created_at");--> statement-breakpoint
CREATE INDEX "api_collections_ws_created_idx" ON "ibrahim"."api_collections" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "deployed_endpoints_ws_method_path_idx" ON "ibrahim"."deployed_endpoints" USING btree ("workspace_id","method","path");--> statement-breakpoint
CREATE INDEX "deployed_endpoints_ws_created_idx" ON "ibrahim"."deployed_endpoints" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "app_installs_ws_created_idx" ON "ibrahim"."app_installs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "app_installs_source_idx" ON "ibrahim"."app_installs" USING btree ("data_source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "api_tokens_hash_idx" ON "ibrahim"."api_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "audit_logs_ws_created_idx" ON "ibrahim"."audit_logs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "dashboards_ws_created_idx" ON "ibrahim"."dashboards" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "dashboards_share_token_idx" ON "ibrahim"."dashboards" USING btree ("share_token");--> statement-breakpoint
CREATE INDEX "datasets_ws_created_idx" ON "ibrahim"."datasets" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "visualizations_ws_created_idx" ON "ibrahim"."visualizations" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "data_sources_ws_slug_idx" ON "ibrahim"."data_sources" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "data_sources_ws_created_idx" ON "ibrahim"."data_sources" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_owner_key_idx" ON "ibrahim"."secrets" USING btree ("owner_type","owner_id","key");--> statement-breakpoint
CREATE INDEX "secrets_ws_idx" ON "ibrahim"."secrets" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "deploy_targets_ws_created_idx" ON "ibrahim"."deploy_targets" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "deployments_service_created_idx" ON "ibrahim"."deployments" USING btree ("service_id","created_at");--> statement-breakpoint
CREATE INDEX "deployments_ws_created_idx" ON "ibrahim"."deployments" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "env_vars_service_env_key_idx" ON "ibrahim"."env_vars" USING btree ("service_id","environment","key");--> statement-breakpoint
CREATE INDEX "secret_groups_ws_created_idx" ON "ibrahim"."secret_groups" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "services_deploy_ws_created_idx" ON "ibrahim"."services_deploy" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "services_deploy_ws_slug_idx" ON "ibrahim"."services_deploy" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "services_deploy_project_idx" ON "ibrahim"."services_deploy" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "infra_nodes_ws_created_idx" ON "ibrahim"."infra_nodes" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "infra_nodes_agent_token_idx" ON "ibrahim"."infra_nodes" USING btree ("agent_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "infra_nodes_join_token_idx" ON "ibrahim"."infra_nodes" USING btree ("join_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "model_versions_model_version_idx" ON "ibrahim"."model_versions" USING btree ("model_id","version");--> statement-breakpoint
CREATE INDEX "model_versions_model_created_idx" ON "ibrahim"."model_versions" USING btree ("model_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "models_ws_slug_idx" ON "ibrahim"."models" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "models_ws_created_idx" ON "ibrahim"."models" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "monitored_services_ws_created_idx" ON "ibrahim"."monitored_services" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "monitored_services_ws_slug_idx" ON "ibrahim"."monitored_services" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "analytics_events_project_ts_idx" ON "ibrahim"."analytics_events" USING btree ("project_id","ts");--> statement-breakpoint
CREATE UNIQUE INDEX "domains_domain_idx" ON "ibrahim"."domains" USING btree ("domain");--> statement-breakpoint
CREATE INDEX "domains_project_idx" ON "ibrahim"."domains" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "firewall_rules_ws_idx" ON "ibrahim"."firewall_rules" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "git_connections_ws_idx" ON "ibrahim"."git_connections" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "pipeline_runs_project_created_idx" ON "ibrahim"."pipeline_runs" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "projects_ws_created_idx" ON "ibrahim"."projects" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_ws_slug_idx" ON "ibrahim"."projects" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_webhook_token_idx" ON "ibrahim"."projects" USING btree ("webhook_token");--> statement-breakpoint
CREATE UNIQUE INDEX "egress_allowlist_ws_host_idx" ON "ibrahim"."egress_allowlist" USING btree ("workspace_id","host");--> statement-breakpoint
CREATE INDEX "egress_allowlist_ws_idx" ON "ibrahim"."egress_allowlist" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "saved_searches_ws_created_idx" ON "ibrahim"."saved_searches" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "saved_searches_source_idx" ON "ibrahim"."saved_searches" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "machine_history_instance_created_idx" ON "ibrahim"."machine_history" USING btree ("instance_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "machine_instances_machine_key_idx" ON "ibrahim"."machine_instances" USING btree ("machine_id","business_key");--> statement-breakpoint
CREATE INDEX "machine_instances_machine_state_idx" ON "ibrahim"."machine_instances" USING btree ("machine_id","current_state");--> statement-breakpoint
CREATE INDEX "state_machines_ws_created_idx" ON "ibrahim"."state_machines" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "state_machines_webhook_token_idx" ON "ibrahim"."state_machines" USING btree ("webhook_token_hash");--> statement-breakpoint
CREATE INDEX "workflow_runs_wf_created_idx" ON "ibrahim"."workflow_runs" USING btree ("workflow_id","created_at");--> statement-breakpoint
CREATE INDEX "workflows_ws_created_idx" ON "ibrahim"."workflows" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workflows_webhook_token_idx" ON "ibrahim"."workflows" USING btree ("webhook_token_hash");