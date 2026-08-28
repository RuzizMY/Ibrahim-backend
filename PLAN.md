# Ibrahim Backend — Master Plan

> Source of truth: [Backend.md](Backend.md). Each feature has its own plan in [plans/](plans/).
> Stack (fixed): TypeScript · Fastify · Drizzle (PostgreSQL) · BullMQ (Redis) · Elasticsearch event store · S3-compatible object storage.

## How to use

Execute plans **in order** — each plan declares `Depends on`. A plan is done only when its **Acceptance criteria** all pass. Plans reference Backend.md sections (§) instead of duplicating schemas; when a plan and Backend.md disagree, Backend.md wins.

Monolith-first (§2.1): one Fastify app + one worker binary with role flags (`--role scheduler|workflow|alert|pipeline`). Queue boundary (BullMQ) exists from day one.

## Execution order & dependency graph

| # | Plan | Feature | Backend.md | Phase | Depends on |
|---|------|---------|-----------|-------|-----------|
| 00 | [00-foundation.md](plans/00-foundation.md) | Project scaffold, conventions, error envelope, idempotency, migrations, queues, event store client | §2, §3, §21 | 1 | — |
| 01 | [01-auth-rbac.md](plans/01-auth-rbac.md) | Auth, workspaces, members, API tokens, audit log | §4 | 1 | 00 |
| 02 | [02-data-sources.md](plans/02-data-sources.md) | Connectors CRUD, secrets vault, health checks, introspection | §5, §3.3 | 1 | 01 |
| 03 | [03-query-proxy.md](plans/03-query-proxy.md) | ES / SQL / Mongo / HTTP proxy, SSRF guard | §6, §22 | 1 | 02 |
| 04 | [04-saved-searches-overview.md](plans/04-saved-searches-overview.md) | Saved searches + Overview aggregation | §7, §19 | 1 | 03 |
| 05 | [05-realtime-hub.md](plans/05-realtime-hub.md) | SSE/WS hub, Redis pub/sub, tickets, Last-Event-ID | §20 | 2 | 01 |
| 06 | [06-workflow-engine.md](plans/06-workflow-engine.md) | Workflows CRUD, scheduler, sandbox, actions, runs | §8 | 2 | 03, 05 |
| 07 | [07-alert-engine.md](plans/07-alert-engine.md) | Alert rules, evaluator, ack/silence/escalation, notifications | §9 | 2 | 03, 05 |
| 08 | [08-dashboards-viz.md](plans/08-dashboards-viz.md) | Datasets, visualizations, dashboards, panel data, topology graph | §10 | 2 | 03 |
| 09 | [09-pipelines.md](plans/09-pipelines.md) | Git connections, projects, pipeline runner, logs, domains, firewall, analytics | §12 | 3 | 03, 05 |
| 10 | [10-deployments.md](plans/10-deployments.md) | Deploy targets, services, deployments, rollback, env vars, secret groups | §13 | 3 | 09 |
| 11 | [11-api-builder.md](plans/11-api-builder.md) | Collections, request tool, deployed `/x/*` endpoints, cache, jwt/keycloak | §15 | 4 | 03 |
| 12 | [12-models-registry.md](plans/12-models-registry.md) | Models CRUD, provider-proxy predict API | §16 | 4 | 02 |
| 13 | [13-state-machines.md](plans/13-state-machines.md) | Machine defs, instances, event ingress, transition actions | §17 | 4 | 03, 06 |
| 14 | [14-apps-marketplace.md](plans/14-apps-marketplace.md) | App catalog, DDL generation, installer jobs | §18 | 4 | 03 |
| 15 | [15-observe-services.md](plans/15-observe-services.md) | Monitored services, scraping, SLO status, metrics API | §11 | 4 | 03, 05 |
| 16 | [16-infra-management.md](plans/16-infra-management.md) | Nodes, agent ingest, containers, SSH terminal, K8s views, cost | §14 | 5 | 05, 10 |
| 17 | [17-hardening-polish.md](plans/17-hardening-polish.md) | Security consolidation, rate limits, PNG export, share links, extra channels, self-hosted models | §22, §23, §5 leftovers | 5 | all |

```
00 → 01 → 02 → 03 → 04
      │          ├──→ 06 ─→ 13
      └→ 05 ─────┤    07
                 │    08        11   12   14
                 └──→ 09 → 10 → 16        15
                                     17 (last)
```

## Execution strategy (waves)

Run plans in waves; everything inside a wave is parallelizable (separate agents/worktrees OK — each plan owns its `src/modules/<feature>/` dir + its own `db/schema/<feature>.ts`, so merges are additive).

| Wave | Plans | Notes |
|------|-------|-------|
| W0 | 00 | critical path — nothing starts before scaffold |
| W1 | 01 | critical path — auth/RBAC guards used by all |
| W2 | 02 ∥ 05 | 05 (realtime) only needs 01 — do NOT wait for 02/03 |
| W3 | 03 | needs 02 pools |
| W4 | 04 ∥ 06 ∥ 07 ∥ 08 ∥ 09 ∥ 11 ∥ 12 ∥ 14 ∥ 15 | big fan-out — all only need 03 (+05 for 06/07/09/15) |
| W5 | 10 ∥ 13 | 10 after 09; 13 after 06 |
| W6 | 16 | after 10 |
| W7 | 17 | close-out, after all |

**Contention rules for parallel waves** (what makes W4 safe):
1. Shared extension points are **append-only registries** created before the fan-out: dependency registry + connector-type registry (plan 02), overview counts registry (plan 04), SSE `canSubscribe` registry (plan 05), queue names (plan 00). Parallel plans only *register into* them — never edit registry code.
2. New routes register in own module `routes.ts`; `app.ts` uses glob/auto-registration so no shared-file edits.
3. Migrations: drizzle-kit generates per-feature schema files; regenerate migrations serially at wave merge (one `db:generate` after merging a wave).
4. Stubs land with their owner: slack/email dispatch interface in 06 (implemented 17), deploy annotations degrade gracefully in 04/08 until 10 lands.

## Global conventions (bind every plan — §3)

- Base path `/api/v1`; generated endpoints under `/x/`; all routes workspace-scoped via `X-Workspace-Id` header.
- IDs uuid v7 + per-workspace unique `slug`. Timestamps ISO-8601 UTC.
- Cursor pagination `{ items, nextCursor }`; filter/sort query params.
- Error envelope `{ error: { code, message, details } }` (RFC 7807 style).
- `Idempotency-Key` on every mutating route.
- Entity envelope: `id, workspaceId, createdAt, updatedAt, createdBy`.
- Secrets: write-only, masked as `{ set: true }` in GET; vault (AES-256-GCM, `key_version`).
- RBAC at route guard **and** row level (`workspace_id` on every query) — §22.9.
- Zod schemas per route → OpenAPI 3.1 generation → published client types (§2.3).
- Every engine writes structured events to ES `ibrahim-events-*` (§21).

## Definition of done (per plan)

1. Drizzle migrations applied; tables match plan.
2. All listed endpoints implemented with zod validation + RBAC guard + workspace scoping.
3. Audit log entries for actions listed in §4.5.
4. Unit tests for business rules + integration tests for happy path & main error paths.
5. Acceptance criteria in the plan pass.
6. OpenAPI spec regenerated without errors.
