ALTER TYPE "ibrahim"."viz_query_mode" ADD VALUE 'static';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'combo';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'kpi';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'gauge';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'table';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'pivot';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'leaderboard';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'text';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'image';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'divider';--> statement-breakpoint
ALTER TYPE "ibrahim"."viz_type" ADD VALUE 'iframe';--> statement-breakpoint
ALTER TABLE "ibrahim"."visualizations" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ibrahim"."visualizations" ADD COLUMN "query" jsonb;