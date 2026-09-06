ALTER TABLE "ibrahim"."assistant_context_sources"
  ADD COLUMN IF NOT EXISTS "visibility" text NOT NULL DEFAULT 'internal',
  ADD COLUMN IF NOT EXISTS "pinned" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "priority" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "stale_after_days" integer,
  ADD COLUMN IF NOT EXISTS "reindex_every_hours" integer;

ALTER TABLE "ibrahim"."assistant_skills"
  ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone;
