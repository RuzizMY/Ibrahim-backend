# Plan 03 — Query Proxy Layer

> Backend.md: §6, §22.4–5
> Depends on: 02
> Phase: 1

## Goal

All external reads/writes go through the proxy — browser never holds credentials. ES search/console/health/histogram, SQL execute/mutate, Mongo find/aggregate, HTTP request with SSRF guard. Internal `queryProxy` service API reused by workflows (06), alerts (07), datasets (08), endpoints (11), state machines (13), app installer (14).

## Design

`src/modules/query-proxy/` exposes both HTTP routes **and** an internal typed service:
```ts
queryProxy.es.search(sourceId, req) / console / health / histogram / indices
queryProxy.sql.execute(sourceId, { query, params, maxRows, timeoutMs }) / mutate
queryProxy.mongo.find / aggregate
queryProxy.http.request(sourceId, req)
```
Overhead target < 50ms vs direct (§23) — reuse plan-02 pools, no per-call reconnect.

## Tasks

### 1. ES proxy (§6.1)
- [ ] `POST /query/es/:sourceId/search` — accepts raw DSL | `{kql}` | `{lucene}`; server-side KQL/Lucene→DSL translation (port kbn-es-query grammar or minimal translator: field:value, AND/OR/NOT, ranges, wildcards, phrases); optional `timeRange` merged as range filter on `timeRange.field`; returns raw ES response shape untouched (frontend renders it).
- [ ] `POST /query/es/:sourceId/console` — method+path+body passthrough. Path ALLOWLIST: `_search, _count, _mapping, _cat/*, _cluster/health, _aggs`; deny `_delete_by_query`, index deletion (DELETE /index), `_security`, snapshots unless role ≥ Admin. Return `{ status, body }` even on ES errors.
- [ ] `GET /query/es/:sourceId/indices` (reuse plan-02 introspection).
- [ ] `GET /query/es/:sourceId/health` → cluster health + node stats mapped to `{ status, nodes:{total,master,data}, activeShards, relocating, initializing, unassigned, diskUsedPct, nodeStats:[{id,name,cpu,ram,heap}] }`.
- [ ] `POST /query/es/:sourceId/histogram` → date_histogram agg → `[{ time, count }]`.

### 2. SQL proxy (§6.2, §22.5)
- [ ] `POST /query/sql/:sourceId/execute` — bound params only; `maxRows` default 1000 cap 10000 (LIMIT wrap + truncated flag); `timeoutMs` cap 30000 (statement_timeout / driver timeout); read-only transaction where driver supports (pg: `BEGIN READ ONLY`). Viewer+.
- [ ] `POST /query/sql/:sourceId/mutate` — statements `[{type: insert|update|delete, schema, table, values?, where?}]` built via identifier-escaped SQL + bound values; single transaction all-or-nothing; server-side statement-type validation, **no DDL**; Editor+; audit-logged.
- [ ] Result shape `{ columns:[{name,type}], rows: any[][], rowCount, truncated, elapsedMs }` for both dialects.

### 3. Mongo proxy (§6.3)
- [ ] `find` (filter/projection/sort/limit/skip, limit cap) and `aggregate` — reject `$out`/`$merge` stages (deep scan pipeline).

### 4. HTTP proxy (§6.4, §22.4)
- [ ] `POST /query/http/:sourceId/request` — inject bearer token per source (`headerName`, `prefix`); response `{ status, statusText, headers, body, elapsedMs, sizeBytes }`; body size cap.
- [ ] SSRF guard module (shared, reused by webhooks/API-builder): resolve DNS → reject private/link-local/loopback ranges; target must match source `baseUrl` origin; manual redirect handling re-checking every hop; workspace-level allowlist override table.

### 5. RBAC + audit
- [ ] Read routes Viewer+; `mutate` + Admin-gated console verbs audit-logged.

## Acceptance criteria

- Discover-shape test: KQL `service:api AND level:error` over fixture index returns same hits as hand-written DSL.
- Console: `GET /_cat/indices` ok as Editor; `POST /logs/_delete_by_query` → 403 as Editor, allowed as Admin.
- SQL execute: 20k-row table returns 10000 rows `truncated:true`; injection attempt via param stays literal; `DROP TABLE` through mutate → 400.
- Mutate: 2 statements, second violates FK → both rolled back.
- Mongo aggregate with `$out` → 400.
- HTTP proxy: request to `http://169.254.169.254` and to redirect→private target both rejected `ssrf_blocked`.
- Proxy overhead measured < 50ms vs direct driver call on local fixture.
