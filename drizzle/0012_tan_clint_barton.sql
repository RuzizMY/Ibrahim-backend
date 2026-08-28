DROP INDEX "ibrahim"."catalog_spec_versions_api_version_idx";--> statement-breakpoint
ALTER TABLE "ibrahim"."catalog_apis" ADD COLUMN "metrics_binding" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_spec_versions_api_sha_idx" ON "ibrahim"."catalog_spec_versions" USING btree ("api_id","sha256");--> statement-breakpoint
CREATE INDEX "catalog_spec_versions_api_version_idx" ON "ibrahim"."catalog_spec_versions" USING btree ("api_id","version");