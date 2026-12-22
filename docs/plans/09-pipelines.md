# Plan 09 — CI/CD Pipelines

> Backend.md: §12, §22.7–8
> Depends on: 03, 05
> Phase: 3

## Goal

Git connections, projects bound to repos, YAML/visual pipeline definitions, Docker job runner with DAG, live log streaming + artifacts, git webhooks, domains/firewall CRUD, analytics endpoints.

## DB (§12.4)

`git_connections`, `projects` (pipeline_source/branch_rules jsonb, webhook_token), `pipeline_runs` (monthly partitions), `domains`, `firewall_rules`, `analytics_events` (Postgres now — Open Decision #3, revisit >5M events/day).

## Tasks

### 1. Git connections (§12.1–12.2)
- [x] Provider drivers github|gitlab|bitbucket behind one interface: OAuth + PAT auth (tokens in vault); `GET /git-connections/:id/repos?search=`, branches, commits (with per-commit run status merge), repo webhook management.
- [x] Audit create/delete.

### 2. Projects
- [x] CRUD; framework autodetect on connect (lockfiles/config probing: nextjs, node, vite, astro, go, python); branchRules `[{pattern, environment, autoDeploy}]`; webhook_token generated.
- [x] pipelineSource: `{type:"yaml", path:".ibrahim/pipeline.yml"}` (fetched from repo at run time) | `{type:"visual", definition}`; both parse into `PipelineDef` (§12.1 GitHub-Actions-compatible subset) with zod validation + DAG cycle check on `needs`.

### 3. Webhook ingress (§12.2)
- [x] `POST /hooks/git/:provider/:projectToken` — HMAC verification per provider (§22.8); push/PR/tag events → match triggers + branchRules → enqueue run; auto-cancel superseded PR runs (option).

### 4. Runner (worker role `pipeline`, §12.3)
- [x] Ephemeral Docker container per job (dockerode), image per `runsOn`; checkout via provider token; DAG execution via `needs` (parallel where independent).
- [x] Built-in steps: `checkout, setup-node, setup-python, install, test, build, docker-build, docker-push, deploy` (deploy → calls plan-10 deployment manager on success) + raw `run` shell steps.
- [x] Secrets (plan-10 §13.4 groups; env vars) injected as env, **masked in logs** — regex scrub of all secret values before persist/stream (§22.7).
- [x] Log lines → realtime `pipeline-run:{id}` SSE **and** event store; < 1s latency (§23). Format `{jobId, stepId, stream, line, t}`.
- [x] Status lifecycle queued→building→ready|error|canceled (frontend DeployStatus); per-project concurrency limit; cancel + retry endpoints.
- [x] Artifacts: upload from container → S3; `GET /runs/:runId/artifacts` → signed URLs.

### 5. Runs API + badge
- [x] `GET /projects/:id/runs`, `POST /projects/:id/runs {branch?, sha?}` (manual), `GET /runs/:runId`, `/cancel`, `/retry`, `/logs` (SSE), `/artifacts`.
- [x] `GET /projects/:id/badge.svg?branch=` — public, SVG per latest run status, cacheable.

### 6. Domains, firewall, analytics (§12.2)
- [x] Domains CRUD + `POST /domains/:id/verify` (DNS TXT/CNAME lookup → status/sslStatus update). SSL issuance itself gated on edge-hosting decision — verify + model only.
- [x] Firewall rules CRUD (match ip|country|path|ua, action block|allow|challenge, hits counter).
- [x] Analytics: ingest endpoint (beacon) → `analytics_events`; summary/timeseries/pages/referrers/devices/geo aggregate queries per §12.2 shapes.

## Acceptance criteria

- Push webhook (valid HMAC) on `main` with matching branch rule → run created; invalid HMAC → 401.
- YAML `jobs: build → test(needs build) → [lint, docker(needs test)]` executes in DAG order, lint+docker parallel.
- Secret `TOKEN=abc123` echoed in step output appears as `***` in stored + streamed logs.
- SSE log latency < 1s; artifact uploaded and downloadable via signed URL.
- Cancel mid-build kills container; retry creates new numbered run.
- Badge returns green/red SVG matching latest run; public (no auth).
- Two runs same project with concurrency 1 → second queued until first done.
