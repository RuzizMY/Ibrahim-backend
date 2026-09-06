ALTER TABLE "ibrahim"."assistant_settings" ADD COLUMN "tool_string_limit" integer;--> statement-breakpoint
ALTER TABLE "ibrahim"."assistant_settings" ADD COLUMN "max_tool_result_rows" integer;--> statement-breakpoint
ALTER TABLE "ibrahim"."assistant_settings" ADD COLUMN "max_tool_output_bytes" integer;