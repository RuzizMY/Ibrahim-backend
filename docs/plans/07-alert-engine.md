# Plan 07 — Alert Engine

> Backend.md: §9, NFR 7.3 (runs independent of UI/API)
> Depends on: 03, 05
> Phase: 2

## Goal

Alert rules with threshold conditions over ES/SQL/HTTP, evaluator worker with ok→pending→active→acknowledged→resolved state machine, escalation, silence, notification fan-out with retry, live SSE, full history.

## DB (§9.4)

`alert_rules` (condition/channels/escalation/labels jsonb), `alerts` (instances), `alert_notifications` (kind fire|escalate|resolve, status sent|failed).

## Tasks

### 1. Rules CRUD (§9.1–9.2)
- [x] Zod: severity critical|warning|info; condition `{sourceId, query: es(extract count|{agg})|sql(extract scalar)|http(jsonPath), operator, threshold, forDuration, evaluateEvery}`; channels `[{sourceId, template?}]`; escalation `{afterMinutes, channels}|null`; labels.
- [x] Routes: CRUD + `POST /alert-rules/:id/test` → evaluate immediately `{ value, wouldFire }` (no state change, no notify).
- [x] Audit rule changes (§4.5); register source deps.

### 2. Evaluator (worker role `alert` — NFR 7.3)
- [x] Standalone loop needing only DB + query-proxy internals + channel drivers — boots without api service; own `/healthz`.
- [x] Repeatable job per enabled rule at `evaluateEvery`; lag target < evaluateEvery + 10s (§23).
- [x] Extract value: ES count | named agg value; SQL first row first col; HTTP jsonPath.
- [x] State machine per rule: `ok → pending` (breach starts) → `active` when breached continuously ≥ `forDuration` (track `pendingSince` in rule eval-state Redis/DB) → `acknowledged` (manual) → `resolved` (manual, or auto-resolve when condition clears — configurable flag, default on). Query failure ≠ breach: mark rule eval error, emit event, keep state (never crash — NFR 7.3).
- [x] On `active`: create `alerts` row, fan out notifications; on resolve: resolve-notifications.

### 3. Escalation & silence (§9.3)
- [x] Escalation timer starts at active (delayed BullMQ job `afterMinutes`); canceled by acknowledge; fires secondary channels **once**, kind `escalate`.
- [x] `POST /alerts/:id/silence {until}` — suppresses notifications, evaluation continues; expiry auto-clears.

### 4. Notifications
- [x] Delivery via same channel connectors as workflow actions (reuse plan-06 dispatchers); template default: rule name, severity, value vs threshold, link.
- [x] Retry 3× exponential backoff; every attempt (success/failure) → `alert_notifications` row + event store.

### 5. Instance API + stream (§9.2)
- [x] `GET /alerts` filters status/severity/ruleId; `GET /alerts/:id`; `POST acknowledge|resolve{note?}|silence{until}` (Viewer may ack if assigned — configurable, default Editor+).
- [x] `GET /alerts/:id/history` → state transitions + notification log (from event store + notifications table).
- [x] Every state change published to `alerts` SSE channel (topbar bell) + event store.
- [x] Wire real `recentAlerts` + `servicesUnhealthy`-style counts into plan-04 overview registry.

## Acceptance criteria

- Rule threshold >5 for 2m evaluate 30s over fixture: value 10 → pending at first breach, active only after 2m continuous, notification sent once; dip below mid-pending resets to ok, no notification.
- Acknowledge before `afterMinutes` → escalation never fires; without ack → escalation fires exactly once on secondary channel.
- Silence: state transitions continue, zero notifications until `until` passes.
- Notification target down → 3 retry attempts logged, final `failed` row; evaluator keeps ticking.
- Kill api process → evaluator still evaluates + notifies (integration test with api stopped).
- SSE `alerts` channel receives fire + resolve events; `/alerts/:id/history` shows full timeline.
