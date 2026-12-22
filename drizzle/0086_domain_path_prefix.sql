-- Path-prefixed app domains: several applications share one hostname and the
-- path decides which one answers (api.example.com/service-a, /service-b).
-- Additive: every existing domain keeps '' — the whole hostname — and the new
-- index refuses exactly what the old one did for them.
ALTER TABLE "ibrahim"."domains" ADD COLUMN IF NOT EXISTS "path_prefix" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."app_domains_ext" ADD COLUMN IF NOT EXISTS "strip_prefix" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "domains_domain_path_idx" ON "ibrahim"."domains" ("domain", "path_prefix");
--> statement-breakpoint
DROP INDEX IF EXISTS "ibrahim"."domains_domain_idx";
