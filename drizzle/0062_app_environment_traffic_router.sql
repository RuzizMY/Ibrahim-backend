-- How users move between releases for one application environment.
--
-- Keep this separate from `target_id`: a deploy target is where the app runs,
-- while a traffic router is the load balancer/proxy/ingress that can send a
-- little traffic to the new release before promotion.
ALTER TABLE "ibrahim"."app_environments" ADD COLUMN IF NOT EXISTS "traffic_router" jsonb;
