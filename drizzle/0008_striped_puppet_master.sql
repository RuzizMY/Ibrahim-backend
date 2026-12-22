CREATE TYPE "ibrahim"."page_attachment_kind" AS ENUM('image', 'file');--> statement-breakpoint
CREATE TYPE "ibrahim"."page_version_kind" AS ENUM('auto', 'manual', 'restore');--> statement-breakpoint
CREATE TABLE "ibrahim"."blocks" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"parent_id" text,
	"type" text NOT NULL,
	"props" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"content" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."page_attachments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"block_id" text,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer DEFAULT 0 NOT NULL,
	"storage_key" text NOT NULL,
	"kind" "ibrahim"."page_attachment_kind" DEFAULT 'file' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."page_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"kind" "ibrahim"."page_version_kind" DEFAULT 'auto' NOT NULL,
	"label" text,
	"title" text DEFAULT '' NOT NULL,
	"icon" jsonb,
	"cover" jsonb,
	"doc" jsonb NOT NULL,
	"plain_text" text DEFAULT '' NOT NULL,
	"block_count" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."pages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"parent_id" uuid,
	"position" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"icon" jsonb,
	"cover" jsonb,
	"properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"doc" jsonb,
	"doc_version" integer DEFAULT 0 NOT NULL,
	"plain_text" text DEFAULT '' NOT NULL,
	"block_count" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"last_edited_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "blocks_page_parent_pos_idx" ON "ibrahim"."blocks" USING btree ("page_id","parent_id","position");--> statement-breakpoint
CREATE INDEX "blocks_ws_created_idx" ON "ibrahim"."blocks" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "page_attachments_ws_created_idx" ON "ibrahim"."page_attachments" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "page_attachments_page_idx" ON "ibrahim"."page_attachments" USING btree ("page_id");--> statement-breakpoint
CREATE INDEX "page_versions_page_version_idx" ON "ibrahim"."page_versions" USING btree ("page_id","version");--> statement-breakpoint
CREATE INDEX "page_versions_page_created_idx" ON "ibrahim"."page_versions" USING btree ("page_id","created_at");--> statement-breakpoint
CREATE INDEX "pages_ws_created_idx" ON "ibrahim"."pages" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "pages_ws_parent_pos_idx" ON "ibrahim"."pages" USING btree ("workspace_id","parent_id","position");--> statement-breakpoint

-- ── hand-added (plan 18) ──────────────────────────────────────────────────────
-- Not expressible in the Drizzle schema: a generated column, partial unique
-- indexes over a nullable parent_id, and GIN indexes.

-- Full-text search over title + materialized body text. Deliberately NOT
-- declared in src/db/schema/pages.ts: drizzle's select() enumerates declared
-- columns, so leaving it undeclared keeps it invisible to the ORM (reached only
-- through sql`` fragments) and keeps drizzle-kit out of generated-column DDL.
-- 'simple' config, not 'english': no stemming surprises across mixed-language
-- content, and predictable behaviour for the to_tsquery(':*') prefix path.
ALTER TABLE "ibrahim"."pages" ADD COLUMN "search_tsv" tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce("title", '')), 'A') ||
    setweight(to_tsvector('simple', left(coalesce("plain_text", ''), 900000)), 'B')
  ) STORED;--> statement-breakpoint
CREATE INDEX "pages_ws_search_idx" ON "ibrahim"."pages" USING GIN ("search_tsv");--> statement-breakpoint

-- Trigram index for fuzzy title matching in the quick switcher. pg_trgm may
-- need elevated privileges on a managed instance; if CREATE EXTENSION fails,
-- drop this index and the one above it — the to_tsquery(':*') prefix path in
-- GET /pages/search still covers the switcher.
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX "pages_title_trgm_idx" ON "ibrahim"."pages" USING GIN ("title" gin_trgm_ops);--> statement-breakpoint

-- Page sibling position uniqueness. A plain unique index on (parent_id, position)
-- cannot work: parent_id is nullable and Postgres compares NULLs as distinct, so
-- every root row would bypass the constraint. Two partial indexes instead.
-- Safe to make unique here because a page move rewrites exactly one row per
-- request, with a server-computed key.
CREATE UNIQUE INDEX "pages_root_pos_idx" ON "ibrahim"."pages" ("workspace_id","position")
  WHERE "parent_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pages_child_pos_idx" ON "ibrahim"."pages" ("parent_id","position")
  WHERE "parent_id" IS NOT NULL;--> statement-breakpoint

-- Blocks get NON-unique lookup indexes on purpose. Unique would break ordinary
-- edits: one batch rewrites many sibling positions with sequential statements,
-- and Postgres checks unique indexes per-statement (partial indexes cannot be
-- DEFERRABLE), so a plain two-block swap would raise 23505 and fail the user's
-- autosave. Duplicate keys are instead detected by needsRebalance() inside the
-- same transaction and re-keyed, and byPosition() breaks ties on id so ordering
-- stays deterministic in the meantime. Failing a save is far worse than a
-- momentarily arbitrary order between two blocks.
CREATE INDEX "blocks_root_pos_idx" ON "ibrahim"."blocks" ("page_id","position")
  WHERE "parent_id" IS NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "blocks_child_pos_idx" ON "ibrahim"."blocks" ("parent_id","position")
  WHERE "parent_id" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint

-- The hot path for materializing a page's document.
CREATE INDEX "blocks_page_live_idx" ON "ibrahim"."blocks" ("page_id")
  WHERE "deleted_at" IS NULL;