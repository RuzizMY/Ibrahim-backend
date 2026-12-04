-- docs/APP_STORAGE.md S1 — persistent disks for an application's environments.
-- One row per disk per environment. The row is the intent; the PersistentVolumeClaim
-- is created by the kubernetes deploy driver and read back live. Additive only.
CREATE TABLE IF NOT EXISTS "ibrahim"."app_volumes" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "environment_id" uuid NOT NULL,
  "name" text NOT NULL,
  "mount_path" text NOT NULL,
  "size_gb" integer NOT NULL,
  "storage_class" text,
  "access_mode" text DEFAULT 'ReadWriteOnce' NOT NULL,
  "fs_group" integer,
  "applied_at" timestamp with time zone,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_volumes_env_name_idx" ON "ibrahim"."app_volumes" USING btree ("app_id","environment_id","name");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_volumes_env_mount_idx" ON "ibrahim"."app_volumes" USING btree ("app_id","environment_id","mount_path");
