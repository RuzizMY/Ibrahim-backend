-- docs/TEAMS.md TM1-TM4 — teams, module access, ownership, per-object grants,
-- on-call rotations and team service accounts. New tables plus one nullable
-- column on users; nothing existing changes meaning.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."teams" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"external_id" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "teams_ws_slug_idx" ON "ibrahim"."teams" USING btree ("workspace_id","slug");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "teams_ws_external_idx" ON "ibrahim"."teams" USING btree ("workspace_id","external_id") WHERE "external_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."team_members" (
	"team_id" uuid NOT NULL REFERENCES "ibrahim"."teams"("id") ON DELETE cascade,
	"user_id" uuid NOT NULL,
	"team_role" text DEFAULT 'member' NOT NULL,
	"added_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_members_team_id_user_id_pk" PRIMARY KEY("team_id","user_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_members_user_idx" ON "ibrahim"."team_members" USING btree ("user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."module_settings" (
	"workspace_id" uuid NOT NULL,
	"module" text NOT NULL,
	"restricted" boolean DEFAULT false NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "module_settings_workspace_id_module_pk" PRIMARY KEY("workspace_id","module")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."module_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"module" text NOT NULL,
	"level" text NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "module_grants_subject_idx" ON "ibrahim"."module_grants" USING btree ("workspace_id","subject_kind","subject_id","module");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "module_grants_ws_module_idx" ON "ibrahim"."module_grants" USING btree ("workspace_id","module");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."resource_owners" (
	"workspace_id" uuid NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"team_id" uuid NOT NULL REFERENCES "ibrahim"."teams"("id") ON DELETE cascade,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_owners_workspace_id_resource_type_resource_id_pk" PRIMARY KEY("workspace_id","resource_type","resource_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resource_owners_team_idx" ON "ibrahim"."resource_owners" USING btree ("team_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."resource_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"level" text NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "resource_grants_subject_idx" ON "ibrahim"."resource_grants" USING btree ("workspace_id","resource_type","resource_id","subject_kind","subject_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resource_grants_ws_type_idx" ON "ibrahim"."resource_grants" USING btree ("workspace_id","resource_type");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ibrahim"."team_oncall_schedules" (
	"team_id" uuid PRIMARY KEY NOT NULL REFERENCES "ibrahim"."teams"("id") ON DELETE cascade,
	"workspace_id" uuid NOT NULL,
	"rotation" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"handoff_hours" integer DEFAULT 168 NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"overrides" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_oncall_ws_idx" ON "ibrahim"."team_oncall_schedules" USING btree ("workspace_id");
--> statement-breakpoint
ALTER TABLE "ibrahim"."users" ADD COLUMN IF NOT EXISTS "service_team_id" uuid;
