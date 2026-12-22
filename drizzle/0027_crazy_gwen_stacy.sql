CREATE TYPE "ibrahim"."telemetry_platform" AS ENUM('linux', 'kubernetes', 'docker', 'windows');--> statement-breakpoint
ALTER TABLE "ibrahim"."telemetry_collectors" ADD COLUMN "platform" "ibrahim"."telemetry_platform" DEFAULT 'linux' NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."telemetry_collectors" ADD COLUMN "cluster_id" uuid;