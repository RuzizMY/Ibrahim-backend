# Plan 13 — State Machine Engine

> Backend.md: §17
> Depends on: 03 (sql/webhook actions), 06 (workflow action)
> Phase: 4

## Goal

State machine definitions (states/transitions/conditions/actions), validation, instances keyed by businessKey, transactional event delivery, queued at-least-once actions, external webhook ingress, full history.

## DB (§17.2)

`state_machines` (definition/layout jsonb, webhook_token), `machine_instances` (UNIQUE(machine_id, business_key)), `machine_history`.

## Tasks

### 1. Definitions
- [x] CRUD; zod per §17.1: states (kind initial|normal|final, entryActions), transitions (event, conditionLogic AND|OR, conditions `{field, operator ∈ == != > >= < <= contains exists, value}`, actions); `layout` opaque.
- [x] `POST /:id/validate` → `{ok, errors}`: exactly one initial state, no unreachable states (BFS from initial), transitions reference existing states, final states have no outgoing, action refs (sourceId/workflowId) exist.
- [x] status active|paused — paused machines reject events (409).

### 2. Instances & event delivery (§17.2 semantics)
- [x] `POST /:id/instances {businessKey, context?}` → instance at initial state (run initial entryActions); UNIQUE conflict → 409.
- [x] `POST /instances/:id/events {event, payload}`:
  - `SELECT ... FOR UPDATE` instance row (no concurrent double-transitions).
  - Transitions from currentState matching event; conditions resolve fields from `payload.*` then `context.*`; AND/OR logic; operators incl. contains (string/array), exists.
  - First matching transition wins → update state + context merge, append `machine_history` (conditionsEvaluated, actionsRun refs), mark completed if final state.
  - Actions enqueued **post-commit** (BullMQ `machine-actions`, at-least-once, idempotency key = history row id + action index).
  - No matching transition → 200 `{transitioned:false}` + history "ignored" entry (chosen + documented in engine.ts).
- [x] Action executors: sql (plan-02 pool, `:name` params bound from payload/context), webhook (SSRF-guarded), workflow (enqueue plan-06 run with payload as ctx).
- [x] `POST /hooks/state-machines/:machineToken {businessKey, event, payload}` — external ingress, token auth, auto-create instance option off by default; rate-limited (§22.8).
- [x] `GET /:id/instances?state=&status=`, `GET /instances/:id` + history.
- [x] All transitions → event store.

## Acceptance criteria

- Order machine fixture (created→paid→shipped→delivered final): event sequence walks states, history complete with evaluated conditions.
- Condition `amount > 100` with payload 50 → transition not taken; OR-logic branch verified.
- 20 concurrent `payment.confirmed` posts to same instance → exactly one transition (row-lock test).
- Action worker crash after commit → action retried (at-least-once), idempotency key prevents double side-effect at executor.
- Validate catches: no initial, unreachable state, transition to missing state.
- Webhook ingress with bad token → 404; final-state instance rejects further events.
