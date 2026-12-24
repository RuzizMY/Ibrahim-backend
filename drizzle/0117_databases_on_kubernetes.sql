-- One-click databases, second place to run: a Kubernetes cluster. A row now belongs to a
-- Fleet Agent node (node_id) OR to a cluster + namespace (cluster_id, namespace) — never
-- both. Additive: every row written by 0116 keeps its node and reads exactly as before.
ALTER TABLE "ibrahim"."host_databases" ALTER COLUMN "node_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "ibrahim"."host_databases" ADD COLUMN IF NOT EXISTS "cluster_id" uuid;
--> statement-breakpoint
ALTER TABLE "ibrahim"."host_databases" ADD COLUMN IF NOT EXISTS "namespace" text;
--> statement-breakpoint
ALTER TABLE "ibrahim"."host_databases" ADD COLUMN IF NOT EXISTS "storage_gb" integer;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "host_databases_cluster_name_idx" ON "ibrahim"."host_databases" USING btree ("cluster_id","namespace","name") WHERE "cluster_id" IS NOT NULL;
