# Plan 00 — Foundation & Scaffold

> Backend.md: §2 (architecture), §3 (conventions), §21 (observability), §23 (NFR)
> Depends on: — (first plan)
> Phase: 1

## Goal

Runnable skeleton every later plan builds on: Fastify app, Drizzle + migrations, BullMQ queues, Redis, ES event-store client, config, error envelope, idempotency, health endpoints, OpenAPI generation, worker binary with role flags.

## Status: ✅ DONE (2026-07-04)

11/11 tests pass; server + worker boot verified live (healthz/readyz/openapi/metrics/404 envelope; queue→worker job completed; scheduler leader lock acquired; ES-down degradation logged, not crashed). Deferred: ESLint/Prettier config, full OTel SDK (request-id propagation in place; SDK wiring → plan 17), docker-compose written but unverified (no Docker on this machine — local brew redis/postgres used; no local ES, event store runs in degraded drop mode).

## Tasks

### 1. Project scaffold
- [ ] `pnpm init`, TypeScript strict, ESLint/Prettier, `tsx` dev runner, `vitest`.
- [ ] Layout:
  ```
  src/
    app.ts            # buildApp(): Fastify instance (register plugins/routes)
    server.ts         # api entrypoint
    worker.ts         # worker entrypoint, --role flag (scheduler|workflow|alert|pipeline|deploy)
    config.ts         # env-validated config (zod): DATABASE_URL, REDIS_URL, ES_URL, S3_*, KMS master key, PORT
    db/               # drizzle schema per feature: db/schema/<feature>.ts, db/index.ts (client)
    plugins/          # fastify plugins: errors, idempotency, auth (plan 01), rbac, workspace-scope, audit
    modules/<feature>/ # routes.ts, service.ts, repo.ts, schemas.ts (zod)
    queue/            # BullMQ queue defs + typed job payloads
    events/           # event-store writer (ES bulk, ibrahim-events-*)
    lib/              # shared: pagination, slug, uuid v7, errors
  drizzle/            # generated SQL migrations
  ```
- [ ] Docker Compose for dev: postgres:16, redis:7, elasticsearch:8 (single node), minio.

### 2. Fastify core plugins
- [ ] Error envelope plugin: all thrown `AppError(code, message, details, httpStatus)` → `{ error: { code, message, details } }`; unhandled → `internal_error`, logged.
- [ ] Zod type provider (`fastify-type-provider-zod`) + `@fastify/swagger` → OpenAPI 3.1 at `/api/v1/openapi.json`.
- [ ] Pagination helper: `parseCursor/encodeCursor` (base64 of `(created_at, id)`), `{ items, nextCursor }` envelope.
- [ ] Idempotency plugin: on mutating verbs with `Idempotency-Key`, store `(workspace_id, key, request_hash, response)` in Redis 24h; replay returns stored response; mismatch hash → `409 idempotency_key_reuse`.
- [ ] `X-Workspace-Id` scoping plugin: resolves + attaches `req.workspaceId` (validation vs membership added in plan 01).
- [ ] Rate-limit plugin scaffold (`@fastify/rate-limit`, Redis store) — per-IP default; per-token wiring in plan 01.

### 3. Data layer
- [ ] Drizzle client + `drizzle-kit` migrations; `pnpm db:generate`, `db:migrate` scripts.
- [ ] Common column helpers: `id` (uuid v7 default), `workspaceId`, `createdAt/updatedAt`, `createdBy`, `slugUnique(workspace_id, slug)`.
- [ ] uuid v7 generator util.

### 4. Queue & event bus
- [ ] BullMQ connection factory; queues: `workflow-runs`, `alert-evals`, `pipeline-jobs`, `deployments`, `app-installs`, `notifications`, `health-checks`, `machine-actions`.
- [ ] Typed job payload contracts in `queue/types.ts`.
- [ ] Worker binary: `worker.ts --role X` registers only that role's processors; `--role all` for dev.
- [ ] Scheduler skeleton: BullMQ repeatable-job leader with Redis lock (single leader, §2.1); tick accuracy ±5s (§23).

### 5. Event store client (§21)
- [ ] ES client wrapper: `emitEvent({ workspaceId, kind, resourceType, resourceId, actor, payload })` → bulk buffered write to `ibrahim-events-*` datastream; failure = log + drop, never crash caller (NFR 7.3).
- [ ] Index templates bootstrap on startup: `ibrahim-events-*`, `ibrahim-workflow-runs-*`, `ibrahim-metrics-*`.

### 6. Observability (§21)
- [ ] `/healthz` (liveness), `/readyz` (DB + Redis + queue ping), `/metrics` (Prometheus via `prom-client`).
- [ ] Structured JSON logs (pino); request-id + OpenTelemetry trace propagation api → queue → worker (context in job payload).

## Acceptance criteria

- `docker compose up` + `pnpm dev` → `/healthz`, `/readyz`, `/metrics`, `/api/v1/openapi.json` respond.
- Throwing `AppError` in a test route returns exact §3.1 envelope.
- Same `Idempotency-Key` twice → identical response, handler runs once (integration test).
- `worker --role all` starts, consumes a test job, writes an event visible in `ibrahim-events-*`.
- Migration round-trip: `db:generate` + `db:migrate` clean on fresh DB.
