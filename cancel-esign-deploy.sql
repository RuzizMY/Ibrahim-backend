-- Cancel the stuck esign-module deploy (one-off, run in the SQL editor of the
-- PRODUCTION database). Step 1 only reads. Step 2 writes, in one transaction.
SET search_path = ibrahim, public;

-- ── Step 1: look first (read-only) ───────────────────────────────────────────
-- the application
SELECT id, name, slug, status, service_id, project_id
FROM applications
WHERE slug ILIKE 'esign-module%';

-- deployments still pending / in progress
SELECT d.id, d.environment, d.version, d.status, d.created_at
FROM deployments d
JOIN applications a ON a.service_id = d.service_id
WHERE a.slug = 'esign-module' AND d.status IN ('pending', 'in_progress');

-- builds still queued / building
SELECT r.id, r.number, r.status, r.created_at
FROM pipeline_runs r
JOIN applications a ON a.project_id = r.project_id
WHERE a.slug = 'esign-module' AND r.status IN ('queued', 'building');

-- ── Step 2: cancel (all or nothing) ──────────────────────────────────────────
BEGIN;

-- 1. deployments → failed ("canceled")
UPDATE deployments d
SET status = 'failed', error = 'canceled', finished_at = now()
FROM applications a
WHERE a.service_id = d.service_id
  AND a.slug = 'esign-module'
  AND d.status IN ('pending', 'in_progress');

-- 2. builds → canceled
UPDATE pipeline_runs r
SET status = 'canceled', error = 'canceled by hand — the worker had stopped', finished_at = now()
FROM applications a
WHERE a.project_id = r.project_id
  AND a.slug = 'esign-module'
  AND r.status IN ('queued', 'building');

-- 3. close every timeline attempt that never reached a final phase, so the app
--    page stops showing "deploying" and the Deploy button is usable again.
--    An attempt is keyed by its run id, else its deployment id (as the API groups them).
INSERT INTO app_deploy_events
  (id, workspace_id, app_id, deployment_id, run_id, type, phase, status, message, data, at)
SELECT gen_random_uuid(), e.workspace_id, e.app_id,
       max(e.deployment_id::text)::uuid, e.run_id,
       'DeploymentCanceled', 'canceled', 'skipped', 'Canceled by hand',
       '{"canceled": true}'::jsonb, now()
FROM app_deploy_events e
JOIN applications a ON a.id = e.app_id
WHERE a.slug = 'esign-module'
GROUP BY e.workspace_id, e.app_id, e.run_id, CASE WHEN e.run_id IS NULL THEN e.deployment_id END
HAVING bool_and(e.phase NOT IN ('success', 'failed', 'canceled', 'rolled_back'));

-- 4. the cached app status; the API recomputes it on the next read anyway
UPDATE applications SET status = 'failed' WHERE slug = 'esign-module' AND status = 'deploying';

COMMIT;
