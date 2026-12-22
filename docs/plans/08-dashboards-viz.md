# Plan 08 — Datasets, Visualizations, Dashboards

> Backend.md: §10
> Depends on: 03
> Phase: 2

## Goal

Replace localStorage persistence: datasets (saved queries), visualizations (13 chart types), dashboards (panels/variables/time ranges), per-panel data endpoints for parallel loading, annotations, share links, derived topology graph.

## DB (§10.4)

`datasets`, `visualizations`, `dashboards` (panels/variables jsonb, share_token).

## Tasks

### 1. Datasets (§10.1–10.2)
- [x] CRUD; fields `[{key,label,kind:dimension|metric}]`, cache `{ttlSeconds}|null`.
- [x] `POST /datasets/:id/run {variables?}` → `{fields, rows, elapsedMs, fromCache}` — executes via queryProxy per source kind; Redis cache keyed (datasetId, variables-hash), TTL from config.
- [x] `POST /datasets/preview {sourceId, query}` — builder live preview, no persistence, row cap.

### 2. Variable interpolation (§10.2)
- [x] `$var` substitution server-side, strict per source kind: SQL → bound params (never string concat); ES → term/terms injection into DSL. Reject unknown variables.
- [x] Dashboard variables: static values | query-sourced (`{sourceId, query}` → first column distinct values); defaultValue.

### 3. Visualizations
- [x] CRUD matching frontend `VizConfig` exactly: 13 chart types enum, queryMode dataset|custom, xKey/seriesKeys, compare overlay|side-by-side|normalized, graph mapping `{sourceKey,targetKey,labelKey?,valueKey?}`.
- [x] `POST /visualizations/:id/data {variables?, timeRange?}` → `{fields, rows}` (resolves dataset or customQuery).

### 4. Dashboards
- [x] CRUD: panels `[{id,title,vizId?|inline,layout{x,y,w,h},timeOverride?}]`, variables, refreshInterval, timeRange, tags.
- [x] `POST /dashboards/:id/panels/:panelId/data {variables,timeRange}` — per-panel endpoint so UI fetches **in parallel** (NFR 7.1); per-panel timeout 10s (§23).
- [x] `GET /dashboards/:id/annotations?from=&to=` → deployment + alert events in range (event store query; deployments populate after plan 10 — degrade to alerts-only until then).
- [x] `POST /dashboards/:id/share` → `{url, token}` (random token stored); `GET /shared/dashboards/:token` public read-only (no session; serves dashboard def + panel-data via token-scoped route); revoke on regenerate.
- [x] `POST /dashboards/:id/export {format:"png"}` → stub returning `501 not_implemented` w/ job scaffold (delivered plan 17).

### 5. Topology graph (§10.3)
- [x] `GET /topology/graph` — derived, not stored: nodes from data sources/indices/dashboards/alert rules/services; edges from refs (workflow→source, viz→dataset→source, alert→source, installed app→source). Built from dependency registry (plan 02) + module queries; Redis cache 60s.

## Acceptance criteria

- Dataset run with `$host` variable: SQL path uses bound param (assert via query log), ES path injects term filter; `'; DROP TABLE` as variable value stays literal.
- Cached dataset: second run within TTL → `fromCache:true`, no source query.
- Panel endpoint: slow source stubbed at 15s → 504 for that panel at 10s, other panels unaffected.
- Share link: fetch without session works read-only; token regeneration invalidates old link.
- Topology graph reflects a workflow+viz+alert fixture with correct edges; second call within 60s cached.
