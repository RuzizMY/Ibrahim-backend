-- docs/KUBE.md "Data enhancements" — three new tables, nothing existing touched.
--   k8s_workload_owners  who owns a workload (or a whole namespace) and who to escalate to
--   k8s_capacity_daily   one row per cluster · pool · UTC day, written by the health probe;
--                        the history a capacity forecast needs (k8s_cluster_health keeps 72h)
--   k8s_cost_rates       an operator's own price for a cluster's capacity, for clusters the
--                        public catalogue cannot price (on-prem, k3s, negotiated rates)
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."k8s_workload_owners" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"cluster_id" uuid,
	"namespace" text NOT NULL,
	"kind" text,
	"name" text,
	"team" text DEFAULT '' NOT NULL,
	"owner_user_id" uuid,
	"contact" text DEFAULT '' NOT NULL,
	"escalation" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"runbook_url" text,
	"notes" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "k8s_workload_owners_scope_idx" ON "ibrahim"."k8s_workload_owners" USING btree ("workspace_id", COALESCE("cluster_id", '00000000-0000-0000-0000-000000000000'::uuid), "namespace", COALESCE("kind", ''), COALESCE("name", ''));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."k8s_capacity_daily" (
	"workspace_id" uuid NOT NULL,
	"cluster_id" uuid NOT NULL,
	"day" date NOT NULL,
	"pool" text NOT NULL,
	"nodes" integer DEFAULT 0 NOT NULL,
	"cpu_allocatable" double precision DEFAULT 0 NOT NULL,
	"memory_allocatable" double precision DEFAULT 0 NOT NULL,
	"cpu_requested_peak" double precision DEFAULT 0 NOT NULL,
	"memory_requested_peak" double precision DEFAULT 0 NOT NULL,
	"pods_pending_peak" integer DEFAULT 0 NOT NULL,
	"samples" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "k8s_capacity_daily_pk" PRIMARY KEY ("cluster_id", "day", "pool")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "k8s_capacity_daily_ws_idx" ON "ibrahim"."k8s_capacity_daily" USING btree ("workspace_id", "day");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."k8s_cost_rates" (
	"cluster_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"cost_per_core_hour" double precision NOT NULL,
	"cost_per_gib_hour" double precision NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
