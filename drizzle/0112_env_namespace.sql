-- Namespace per environment (Kubernetes). Null keeps the shipped behaviour: the
-- environment deploys into the service's namespace as `<slug>-<slot>`. Set, the
-- environment deploys into its OWN namespace under the app's bare slug, so every
-- app in that environment reaches every other by the same short name
-- (`http://billing-api:3000`) in staging and in production alike.
ALTER TABLE "ibrahim"."app_environments" ADD COLUMN IF NOT EXISTS "namespace" text;
