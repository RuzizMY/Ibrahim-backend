CREATE TYPE "ibrahim"."dataset_join_kind" AS ENUM('inner', 'left');--> statement-breakpoint
CREATE TYPE "ibrahim"."semantic_agg" AS ENUM('sum', 'count', 'count_distinct', 'avg', 'min', 'max', 'median', 'percentile');--> statement-breakpoint
CREATE TYPE "ibrahim"."semantic_field_kind" AS ENUM('dimension', 'metric');--> statement-breakpoint
CREATE TYPE "ibrahim"."semantic_type" AS ENUM('text', 'number', 'currency', 'percentage', 'date', 'datetime', 'boolean', 'geo', 'email', 'phone', 'id');--> statement-breakpoint
CREATE TABLE "ibrahim"."dataset_joins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"target_dataset_id" uuid NOT NULL,
	"alias" text NOT NULL,
	"kind" "ibrahim"."dataset_join_kind" DEFAULT 'left' NOT NULL,
	"on" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."semantic_fields" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" "ibrahim"."semantic_field_kind" NOT NULL,
	"expression" text NOT NULL,
	"agg" "ibrahim"."semantic_agg",
	"percentile" text,
	"semantic_type" "ibrahim"."semantic_type" DEFAULT 'text' NOT NULL,
	"format" jsonb,
	"sensitive" boolean DEFAULT false NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "dataset_joins_dataset_idx" ON "ibrahim"."dataset_joins" USING btree ("dataset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dataset_joins_dataset_alias_idx" ON "ibrahim"."dataset_joins" USING btree ("dataset_id","alias");--> statement-breakpoint
CREATE INDEX "semantic_fields_dataset_idx" ON "ibrahim"."semantic_fields" USING btree ("dataset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "semantic_fields_dataset_key_idx" ON "ibrahim"."semantic_fields" USING btree ("dataset_id","key");