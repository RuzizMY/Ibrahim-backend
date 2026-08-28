# Plan 11 — API Builder (Collections + Deployed `/x/*` Endpoints)

> Backend.md: §15, §22.5/8
> Depends on: 03
> Phase: 4

## Goal

Postman-like collections persistence + request send, and deploying SQL queries as live authenticated cached endpoints under `/x/`.

## DB (§15.3)

`api_collections` (items jsonb full tree), `deployed_endpoints` (UNIQUE(workspace_id, method, path)).

## Tasks

### 1. Collections (§15.1)
- [x] CRUD `/api-collections`; `PUT /:id/items` full-tree replace (matches frontend editing model); zod for folder/request tree (http | sql request types).
- [x] `POST /api-collections/import {format:"postman", data}` — Postman v2.1 → collection mapping (folders, requests, headers, body, auth → bearer where possible).
- [x] `POST /api-requests/:id/send` — executes via HTTP proxy rules (§6.4): explicit targets allowed, SSRF guard denies private ranges unless workspace-allowlisted; sql requests run via queryProxy.sql.execute.

### 2. Deployed endpoints (§15.2)
- [x] CRUD: `POST /endpoints` (deploy), `GET /endpoints`, `GET/PATCH /endpoints/:id`, `POST /:id/undeploy`; config per §15.2 `DeployedEndpoint` (source sql only this phase; params `[{name, in: query|path, type, required}]`).
- [x] Path validation: normalized, unique per (workspace, method), no traversal; status not-deployed→deploying→deployed.
- [x] Audit "API deploy" (§4.5).

### 3. Runtime router `ANY /x/:path` (separate router, same process — Open Decision #5)
- [x] Resolve endpoint by (workspace host/header, method, path with path-params).
- [x] Auth modes: none | jwt (HS256/RS256/ES256 verify, issuer/audience checks, secret/JWKS via secretRef) | keycloak (issuer discovery, realm, clientId, requiredRole check).
- [x] Param binding: query/path params validated per declared type/required → **bound SQL params only**; reject endpoint configs whose query interpolates params (`:param` placeholders required — §15.2, §22.5).
- [x] Cache layer: in-memory (LRU per process) | redis strategy; key = endpoint + varyByQuery + varyByAuth; TTL; invalidate on endpoint update.
- [x] CORS per endpoint config (origins/methods/headers/credentials/maxAge) incl. preflight.
- [x] Per-endpoint rate limit default 100 rps configurable (§15.2, §22.8).
- [x] `GET /endpoints/:id/stats` → `{requests24h, p95Ms, cacheHitPct, errors}` — request metrics to event store, aggregate on read.

## Acceptance criteria

- Postman collection import round-trips a fixture with folders + auth.
- Deploy `GET /x/top-users` with `:limit` param → curl with jwt (valid → 200 rows; expired/bad-signature/wrong-audience → 401); keycloak mode verified against mock issuer.
- Param `limit=5'; DROP` → bound literal, no injection; missing required param → 400.
- Cache: second identical call `cacheHit` (assert no SQL); varyByAuth separates two tokens; PATCH endpoint invalidates.
- Rate limit: 429 past configured rps.
- CORS preflight honors configured origins only.
- Stats endpoint reflects generated traffic.
