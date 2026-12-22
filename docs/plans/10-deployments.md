# Plan 10 — Deployment Manager

> Backend.md: §13
> Depends on: 09
> Phase: 3

## Goal

Deploy targets (K8s + SSH first — §24 Phase 3), deployable services with strategies, deployments with health monitoring + rollback, env vars, secret groups, deployment events feeding dashboard annotations + Observe.

## DB (§13.1)

`deploy_targets`, `services_deploy`, `deployments`, `env_vars` (values in vault when isSecret), `secret_groups` + keys.

## Tasks

### 1. Targets (§13.1–13.2)
- [x] CRUD `/deploy-targets` + `POST /:id/test`; type drivers: kubernetes (kubeconfig ref in vault, `@kubernetes/client-node`), ssh (host/user/keyRef, `ssh2`), docker_swarm/vercel/railway as stub drivers behind interface (wire later on demand).

### 2. Services (`/services-deploy`, namespaced vs §11)
- [x] CRUD; strategy rolling|blue_green|canary (+canary steps `{weightPct, holdMinutes}`); healthCheck http|tcp|null; optional link to CI project.
- [x] `GET /services-deploy/:id/timeline` → per-environment which commit/version live (latest healthy deployment per env).

### 3. Deployments (worker role `deploy`)
- [x] `POST /services-deploy/:id/deploy {environment, version, commitSha}` → deployment `pending`; triggeredBy pipeline|manual|rollback per §13.1.
- [x] K8s driver: set image / apply manifest, watch rollout; SSH driver: scripted deploy (pull + restart), capture output.
- [x] Status machine: pending→in_progress→healthy|unhealthy|failed; health-check monitor polls per config, `unhealthy` past failureThreshold; canary step progression (weight, holdMinutes) with auto-rollback option; blue_green switch on healthy.
- [x] Logs → realtime `deployment:{id}` SSE + event store (`logRef`).
- [x] `POST /deployments/:id/rollback` → new deployment `{kind:"rollback", fromDeploymentId}` redeploying previous version; Editor+; audit-logged (§4.5).
- [x] Pipeline hook: plan-09 `deploy` step calls internal `deployments.trigger()` on run success + autoDeploy branch rule.
- [x] Every deployment event → event store → `GET /events/deployments?from=&to=&serviceId=` (feeds plan-08 annotations + plan-15 service events); plug `deploymentsToday` into overview registry.

### 4. Env vars & secret groups (§13.4)
- [x] `GET/PUT /services-deploy/:id/env-vars?environment=` bulk upsert; secret values write-only (vault), GET returns `{key, isSecret, set:true}`.
- [x] `/secret-groups` CRUD scoped workspace|project|service; `PUT /:id/keys {key,value}` write-only; `DELETE /:id/keys/:key`. Injection at pipeline run (plan 09) + deploy time; never readable via API.

## Acceptance criteria

- K8s (kind/minikube fixture): deploy → rollout watched → `healthy`; broken image → `unhealthy` after threshold → auto-rollback creates rollback deployment.
- SSH target (docker sshd fixture): deploy runs script, logs streamed via SSE.
- Rollback endpoint restores previous version; audit row present; timeline shows correct per-env versions.
- Secret env var: PUT then GET masks value; injected into pipeline container env at run.
- Annotations endpoint returns deployment events in range; audit of deploy trigger present.
- Viewer cannot deploy/rollback (403).
