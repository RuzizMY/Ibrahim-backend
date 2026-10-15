-- A manual deploy names an environment ("Deploy" on the staging row). The run
-- carries it so the pipeline's deploy step ships there instead of to the
-- environment the generated definition was provisioned for. Null on every
-- existing run and on push/PR/schedule runs: the definition and branch rules
-- decide, exactly as before.
ALTER TABLE "ibrahim"."pipeline_runs" ADD COLUMN IF NOT EXISTS "environment" text;
