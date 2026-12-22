CREATE TYPE "ibrahim"."app_acme_state" AS ENUM('none', 'pending', 'issued', 'failed', 'unsupported');--> statement-breakpoint
CREATE TYPE "ibrahim"."app_domain_provider" AS ENUM('manual', 'cloudflare');--> statement-breakpoint
CREATE TABLE "ibrahim"."app_domains_ext" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"domain_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"environment_id" uuid,
	"provider" "ibrahim"."app_domain_provider" DEFAULT 'manual' NOT NULL,
	"cloud_account_id" uuid,
	"zone_id" text,
	"record_id" text,
	"target" text DEFAULT '' NOT NULL,
	"routing" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"acme_state" "ibrahim"."app_acme_state" DEFAULT 'none' NOT NULL,
	"cert_expires_at" timestamp with time zone,
	"last_check_at" timestamp with time zone,
	"last_error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."app_scaling" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"instances" integer DEFAULT 1 NOT NULL,
	"autoscale" boolean DEFAULT false NOT NULL,
	"min_instances" integer DEFAULT 1 NOT NULL,
	"max_instances" integer DEFAULT 3 NOT NULL,
	"cpu_target_pct" integer DEFAULT 70 NOT NULL,
	"memory_target_pct" integer,
	"applied_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."domains" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "app_domains_ext_domain_idx" ON "ibrahim"."app_domains_ext" USING btree ("domain_id");--> statement-breakpoint
CREATE INDEX "app_domains_ext_app_idx" ON "ibrahim"."app_domains_ext" USING btree ("app_id");--> statement-breakpoint
CREATE INDEX "app_domains_ext_ws_check_idx" ON "ibrahim"."app_domains_ext" USING btree ("workspace_id","last_check_at");--> statement-breakpoint
CREATE UNIQUE INDEX "app_scaling_app_env_idx" ON "ibrahim"."app_scaling" USING btree ("app_id","environment_id");