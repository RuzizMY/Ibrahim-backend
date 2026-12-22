# Plan 04 — Saved Searches + Overview Aggregation

> Backend.md: §7, §19
> Depends on: 03
> Phase: 1 (completes Phase 1 — frontend can switch settings, sidebar, discover, indices, health, console, sql/discover to live)

## Goal

Persist Discover saved searches (later consumed by workflows as a source), and the `/overview` fan-out endpoint backing the home page.

## Tasks

### 1. Saved searches (§7)
- [x] Table `saved_searches` per §7 (fk → data_sources with dependency registration for plan-02 DELETE 409).
- [x] `GET/POST /saved-searches`, `GET/PATCH/DELETE /saved-searches/:id`; zod: queryLanguage kql|lucene|dsl, filters `[{field,value,negate?}]`, timeRange relative(15m|1h|6h|24h|7d)|absolute.
- [x] Internal resolver `savedSearches.execute(id, overrides?)` → runs via queryProxy.es.search (translates language + filters + timeRange) — used by workflow engine (plan 06).

### 2. Overview (§19)
- [x] `GET /overview` response exactly per §19 shape.
- [x] Fan-out to every ES source in workspace **in parallel**, per-source timeout 2s; timeout/failure → `health:"red"` + reason, never blocks or fails response (NFR 7.3).
- [x] `errorRate24h` + `errorRateSeries`: date_histogram over sources' error-level docs (define convention: `level:error` on default index pattern; make query configurable per workspace later — note in code).
- [x] `recentAlerts`: top 5 active from `alerts` table (empty array until plan 07 lands — table stub or feature-gated join).
- [x] `counts`: workflowsActive, pipelinesRunning, deploymentsToday, servicesUnhealthy — query each table if exists, else 0 (modules land in later plans; write via registry pattern so later plans plug counts in).
- [x] `Cache-Control: max-age=15` + server-side 15s Redis cache per workspace.

## Acceptance criteria

- Saved search CRUD round-trip preserves all fields; delete of referenced source → 409 lists the saved search.
- `execute()` on saved search returns hits matching equivalent manual proxy query.
- Overview with 2 ES sources, one stopped: responds < 2.5s, stopped one `red`, aggregate health correct (worst-of).
- Second call within 15s served from cache (assert no ES calls via mock/spy).
