CREATE TYPE "ibrahim"."dataset_policy_subject" AS ENUM('role', 'user', 'embed');--> statement-breakpoint
CREATE TABLE "ibrahim"."dataset_policies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"subject_type" "ibrahim"."dataset_policy_subject" NOT NULL,
	"subject_id" text NOT NULL,
	"row_filter" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"masked_fields" text[] DEFAULT '{}' NOT NULL,
	"mask_sensitive" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "dataset_policies_dataset_idx" ON "ibrahim"."dataset_policies" USING btree ("dataset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dataset_policies_subject_idx" ON "ibrahim"."dataset_policies" USING btree ("dataset_id","subject_type","subject_id");