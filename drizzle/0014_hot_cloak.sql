CREATE TYPE "ibrahim"."k8s_actor_type" AS ENUM('user', 'workflow', 'system');--> statement-breakpoint
CREATE TYPE "ibrahim"."k8s_operation_status" AS ENUM('ok', 'failed');--> statement-breakpoint
CREATE TABLE "ibrahim"."k8s_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"cluster_id" uuid NOT NULL,
	"actor_type" "ibrahim"."k8s_actor_type" DEFAULT 'user' NOT NULL,
	"actor_id" uuid,
	"verb" text NOT NULL,
	"kind" text DEFAULT '' NOT NULL,
	"namespace" text DEFAULT '' NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "ibrahim"."k8s_operation_status" DEFAULT 'ok' NOT NULL,
	"result" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"duration_ms" integer,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."k8s_role_bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subject_type" text DEFAULT 'user' NOT NULL,
	"subject_id" uuid NOT NULL,
	"cluster_id" uuid,
	"namespace_pattern" text DEFAULT '*' NOT NULL,
	"verbs" text[] DEFAULT '{}' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "k8s_operations_cluster_created_idx" ON "ibrahim"."k8s_operations" USING btree ("cluster_id","created_at");--> statement-breakpoint
CREATE INDEX "k8s_operations_ws_created_idx" ON "ibrahim"."k8s_operations" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "k8s_role_bindings_ws_subject_idx" ON "ibrahim"."k8s_role_bindings" USING btree ("workspace_id","subject_id");