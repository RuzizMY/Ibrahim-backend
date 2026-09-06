CREATE TYPE "ibrahim"."dataset_file_format" AS ENUM('csv', 'excel', 'parquet');--> statement-breakpoint
CREATE TABLE "ibrahim"."dataset_uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"filename" text NOT NULL,
	"format" "ibrahim"."dataset_file_format" NOT NULL,
	"size_bytes" integer NOT NULL,
	"object_key" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ibrahim"."datasets" ALTER COLUMN "source_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."datasets" ALTER COLUMN "query" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "ibrahim"."datasets" ADD COLUMN "source" jsonb;--> statement-breakpoint
CREATE INDEX "dataset_uploads_ws_created_idx" ON "ibrahim"."dataset_uploads" USING btree ("workspace_id","created_at");