# Plan 06 — Workflow Engine

> Backend.md: §8, §22.6
> Depends on: 03 (query proxy), 05 (realtime)
> Phase: 2

## Goal

Workflows CRUD with trigger/source/transform/action shape matching frontend builder, scheduler enqueue, sandboxed transform execution, action dispatch, dry-run, run history + live logs.

## DB (§8.4)

`workflows` (trigger/source/transform/action/graph/concurrency jsonb, retries), `workflow_runs` (steps jsonb, output_ref, monthly partitions, index (workflow_id, created_at desc)).

## Tasks

### 1. CRUD + validation (§8.1–8.2)
- [x] Zod unions exactly per §8.1: trigger schedule(cron,timezone)|interval(everySeconds)|webhook(server-generated token)|alert(alertRuleId,on); source datasource(es|sql|mongo|http query)|saved_search|none; transform python|nodejs (+timeoutMs default 30000, memoryMb default 256); action slack|email|telegram|webhook|index|k8s; `graph` opaque jsonb.
- [x] Routes: CRUD, `/enable|/disable`, `POST /:id/run {dryRun?}` → `{runId}`, `GET /:id/runs` (+`:runId`, `/logs` SSE, `/cancel`), `GET /:id/metrics` → `{runs24h, successRate, errorCount, avgDurationMs}` (SQL aggregate over runs).
- [x] `POST /hooks/workflows/:webhookToken` — no session; constant-time token lookup; enqueue run with payload as ctx; rate-limited (§22.8).
- [x] Cron validation (`cron-parser`) + timezone; register source deps in plan-02 dependency registry.
- [x] Audit: create/update/delete/enable/disable.

### 2. Scheduling
- [x] On create/update/enable: sync BullMQ repeatable job (cron w/ tz, or every-seconds); on disable/delete: remove. Reconcile job on scheduler boot (DB = source of truth).
- [x] Concurrency policy per workflow (§8.1): `allow` | `skip` (drop if a run active) | `queue` (max 1 queued) — enforced at enqueue with Redis lock per workflow id.

### 3. Runner (worker role `workflow`)
- [x] Pipeline per run: **source → transform → action**, each step recorded in `steps` jsonb (status, timings, inputSummary rowCount, error message+stack).
- [x] Source exec via queryProxy / savedSearches.execute; `none` → `rows = []`, webhook payload in ctx.
- [x] Per-run isolation — failure never affects other workflows (NFR 7.3): try/catch whole run, no shared mutable state, queue-level retries off (workflow-level retry policy instead: `retries`, `backoffSeconds`, default 0).
- [x] Cancel: BullMQ job cancel + cooperative flag checked between steps; sandbox kill.

### 4. Transform sandbox (§8.3, §22.6)
- [x] Node: `isolated-vm` — memory limit, timeout, no require/network/fs; input globals `rows`, `ctx`; return JSON-serializable.
- [x] Python: subprocess `python3 -I` with rlimits (CPU, RSS memoryMb), timeout kill, JSON over stdin/stdout protocol; no network via env isolation (document: full net-namespace isolation = container runtime, phase 5 hardening).
- [x] stdout/stderr captured → run log; output size cap 256KB (truncate + flag).

### 5. Actions + templates
- [x] Template engine: `{{path}}` resolution against transform output + run metadata (`{{run.id}}`, `{{workflow.name}}`, `{{rows.length}}`, `{{rows.0.field}}`); no eval — path lookup only.
- [x] Dispatchers: telegram (bot API via connector), webhook (SSRF-guarded, plan 03 module), index (ES bulk to target source), slack + email stubs behind interface (connectors land plan 17), k8s stub (plan 10 targets).
- [x] **Dry-run**: source + transform run, action **skipped**, rendered action preview stored, `trigger:"dry_run"` (§8.3).

### 6. Logs & events
- [x] Log lines → realtime `workflow-run:{id}` + ES `ibrahim-workflow-runs-*` (output_ref pointer in run row).
- [x] Run status transitions published to channel; `notifyUser` on failure.

## Acceptance criteria

- Schedule workflow `*/1 * * * *` fires within ±5s of minute boundary (§23).
- E2E: ES source → python transform (`return {"n": len(rows)}`) → telegram action (mock server) delivers rendered template with `{{n}}`.
- Dry-run: run recorded, action mock NOT called, preview present.
- Sandbox: `while True: pass` killed at timeout, run `error`; `import socket` connect fails; other queued workflows still complete (isolation test).
- Webhook trigger: bad token 404, valid token 202 + run created with payload in ctx.
- Concurrency `skip`: second overlapping run recorded `skipped`.
- Cancel mid-transform → run `canceled`, sandbox process gone.
- SSE log stream shows lines < 1s after emission.
