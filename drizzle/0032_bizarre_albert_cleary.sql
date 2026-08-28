-- PLAN_9 N4 (G11). pgvector is available on Supabase (0.8.x) but not installed by
-- default. IF NOT EXISTS is a no-op when the estate already installed it into
-- `extensions` or `public`, so this is safe on a DB that has it and on one that
-- does not.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "ibrahim"."assistant_context_documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source" text DEFAULT 'repo' NOT NULL,
	"path" text,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"chunk_index" integer DEFAULT 0 NOT NULL,
	"embedding" vector,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "assistant_context_ws_source_idx" ON "ibrahim"."assistant_context_documents" USING btree ("workspace_id","source");--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_context_ws_path_chunk_idx" ON "ibrahim"."assistant_context_documents" USING btree ("workspace_id","path","chunk_index");--> statement-breakpoint
-- Lexical fallback for a workspace with no embedding model configured. Core
-- Postgres full text, not pg_trgm: it needs no extension to be resolvable on the
-- connection's search_path, and it ranks prose better than trigram similarity.
CREATE INDEX "assistant_context_content_fts_idx" ON "ibrahim"."assistant_context_documents" USING gin (to_tsvector('english', "content"));
