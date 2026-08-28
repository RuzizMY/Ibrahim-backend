CREATE TYPE "ibrahim"."catalog_api_kind" AS ENUM('rest', 'graphql', 'async', 'grpc');--> statement-breakpoint
CREATE TYPE "ibrahim"."catalog_event_operation" AS ENUM('publish', 'subscribe');--> statement-breakpoint
CREATE TYPE "ibrahim"."catalog_source_kind" AS ENUM('upload', 'url', 'git');--> statement-breakpoint
CREATE TYPE "ibrahim"."catalog_spec_format" AS ENUM('openapi', 'asyncapi', 'graphql', 'protobuf', 'typespec');--> statement-breakpoint
CREATE TABLE "ibrahim"."catalog_apis" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"kind" "ibrahim"."catalog_api_kind" DEFAULT 'rest' NOT NULL,
	"observe_service_id" uuid,
	"current_version_id" uuid,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."catalog_endpoints" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"api_id" uuid NOT NULL,
	"spec_version_id" uuid NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"operation_id" text,
	"summary" text,
	"description" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"deprecated" boolean DEFAULT false NOT NULL,
	"parameters" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"request_body" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"responses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"security" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"servers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."catalog_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"api_id" uuid NOT NULL,
	"spec_version_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"operation" "ibrahim"."catalog_event_operation" NOT NULL,
	"message_name" text NOT NULL,
	"summary" text,
	"description" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"bindings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."catalog_schemas" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"api_id" uuid NOT NULL,
	"spec_version_id" uuid NOT NULL,
	"name" text NOT NULL,
	"ref" text NOT NULL,
	"kind" text DEFAULT 'object' NOT NULL,
	"description" text,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"example" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."catalog_spec_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"api_id" uuid NOT NULL,
	"version" text NOT NULL,
	"format" "ibrahim"."catalog_spec_format" NOT NULL,
	"spec_version" text,
	"source_kind" "ibrahim"."catalog_source_kind" NOT NULL,
	"source" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"raw_format" text DEFAULT 'json' NOT NULL,
	"raw" text NOT NULL,
	"sha256" text NOT NULL,
	"title" text,
	"description" text,
	"servers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"security_schemes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_current" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_apis_ws_slug_idx" ON "ibrahim"."catalog_apis" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "catalog_apis_ws_created_idx" ON "ibrahim"."catalog_apis" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_endpoints_version_method_path_idx" ON "ibrahim"."catalog_endpoints" USING btree ("spec_version_id","method","path");--> statement-breakpoint
CREATE INDEX "catalog_endpoints_api_idx" ON "ibrahim"."catalog_endpoints" USING btree ("api_id");--> statement-breakpoint
CREATE INDEX "catalog_endpoints_ws_path_idx" ON "ibrahim"."catalog_endpoints" USING btree ("workspace_id","path");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_events_version_channel_op_msg_idx" ON "ibrahim"."catalog_events" USING btree ("spec_version_id","channel","operation","message_name");--> statement-breakpoint
CREATE INDEX "catalog_events_api_idx" ON "ibrahim"."catalog_events" USING btree ("api_id");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_schemas_version_name_idx" ON "ibrahim"."catalog_schemas" USING btree ("spec_version_id","name");--> statement-breakpoint
CREATE INDEX "catalog_schemas_api_idx" ON "ibrahim"."catalog_schemas" USING btree ("api_id");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_spec_versions_api_version_idx" ON "ibrahim"."catalog_spec_versions" USING btree ("api_id","version");--> statement-breakpoint
CREATE INDEX "catalog_spec_versions_ws_created_idx" ON "ibrahim"."catalog_spec_versions" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "catalog_spec_versions_api_created_idx" ON "ibrahim"."catalog_spec_versions" USING btree ("api_id","created_at");