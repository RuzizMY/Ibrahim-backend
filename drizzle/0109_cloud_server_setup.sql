-- docs/BARE_HOST.md C1 — what a created server is set up as: SSH access (off by default,
-- or one narrow block + a public key), a stack preset and hardening. Approved with the
-- request; the steps themselves live on the node (`infra_nodes.onboarding.setup`).
ALTER TABLE "ibrahim"."cloud_servers" ADD COLUMN IF NOT EXISTS "setup" jsonb;
