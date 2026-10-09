# Ibrahim Runtime — public data plane for `/x/*` and `/m/*`

> Scope: the two public runtimes of the API builder ([Backend.md](Backend.md) §15.2 deployed SQL endpoints, §15.5 mock servers).
> Status: **Phase 1 implemented**, Phases 2–4 planned. Update the status table at the bottom as phases land.

## 1. Problem

`ibrahim-api` is the control plane: authenticated CRUD, the editor, sessions. Until Phase 1 it also served the data plane in the same process:

| Route | Handler | What it costs the process |
|---|---|---|
| `ANY /x/*` | [src/modules/api-builder/runtime.ts](src/modules/api-builder/runtime.ts) | Runs customer SQL in-process through the query proxy; holds customer DB pool connections; serializes up to 10k rows on the event loop |
| `ANY /m/<slug>/*` | [src/modules/api-builder/mock-runtime.ts](src/modules/api-builder/mock-runtime.ts) | One Postgres lookup per request, a `delayMs` sleep held open, a base64 decode per file response; no auth |

Both are public, called by third-party clients at volumes we do not control. A flood, a slow customer database or a large result set degraded login, the dashboard and every other API call. Mocks additionally served user-authored HTML from the API's own origin.

## 2. Principle

Split the **control plane** from the **data plane**. The data plane gets its own process, its own domain, its own limits and its own SLO. This is the same decision PLAN_7 made for telemetry ingest ([src/ingest.ts](src/ingest.ts)): same codebase, separate process, minimal plugin set.

## 3. Requirements

### R1 — Process isolation
- A dedicated `ibrahim-runtime` process serves `/x/*` and `/m/*`. It is stateless and horizontally scalable.
- It loads only what the runtimes need: error handler, redis, workspace header scope, the two route plugins, health probes. No cookies, sessions, swagger, realtime hub or module registry.
- The control plane being down must not take the runtime down, and the reverse.
- Later, mock and SQL may split again: mocks never touch a customer database, SQL endpoints hold customer connections, so their blast radius differs.

### R2 — Separate domain (security)
- User-authored content must not be served from an origin where the dashboard session cookie is valid. A mock returning HTML on the API origin can script authenticated calls to `/api/v1/*` as whoever opens it.
- Standard fix: a different **registrable domain** for the runtime (the `githubusercontent.com` pattern), not a subdomain of the app domain, so no cookie scoped to the app domain can ever reach it.
- Until that domain exists, mock responses served from the API's host carry `Content-Security-Policy: sandbox` so the document gets an opaque origin. This is a mitigation, not a substitute for the domain.
- Follow-up: per-mock subdomains, so two workspaces' mocks do not share an origin with each other.

### R3 — Tenant fairness
- Rate limits in layers: per-IP at the edge → per-workspace quota → per-endpoint / per-mock rps.
- Rate limit checks run before any database lookup.
- Per-datasource concurrency cap (redis semaphore). One slow customer database must not occupy every runtime slot; overflow answers `503` with `Retry-After`.
- Per-datasource circuit breaker: repeated failures open the circuit and fail fast.
- Hard caps: response bytes (not only row count), statement timeout, mock `delayMs`, mock file size. Mock file bodies move to object storage instead of the Postgres row.
- Plan quotas: metered requests per workspace per month.

### R4 — No Postgres on the hot path
- Today each request queries Postgres for the endpoint or mock, then the datasource, then the vault.
- Target: an in-memory route table per instance, invalidated over redis pub/sub on deploy / patch / undeploy, with a short TTL as fallback.
- A platform Postgres outage should leave the runtime serving its last known configuration.

### R5 — Customer database connections
- Pools are per process, so N runtime instances multiply connections to each customer database. Keep the per-instance cap small and enforce a global cap with the R3 semaphore, or put PgBouncer in front of Postgres sources.
- Read endpoints should prefer a read replica or a read-only role; write endpoints use a separate least-privilege credential.

### R6 — Observability
- Metrics are currently one Elasticsearch document per request, fire-and-forget. Under a flood that is an unbounded write load on the event store. Replace with an in-process buffer flushed in batches through the existing telemetry queue.
- Per-endpoint p50/p95/p99, error rate, cache hit ratio, rate-limited count; SLOs and alert rules on top.
- Request id returned in a response header; access log lines carry workspace and endpoint ids; deploy, undeploy and auth changes are audited.

### R7 — Deploy lifecycle
- Immutable endpoint versions with rollback (today the row is mutated in place).
- Environments ([environments.ts](src/modules/api-builder/environments.ts)) enforce promotion to production rather than direct edits.
- Graceful drain on shutdown, `/healthz` + `/readyz`, zero-downtime reload.

### R8 — Auth hardening
- JWKS cache with TTL and key rotation, hashed API keys, optional per-endpoint IP allowlist and mTLS.
- WAF and body size limits at the edge.

## 4. Phases

| Phase | Work | Requirements | Why this order |
|---|---|---|---|
| **1** | Runtime process, runtime domain config, mock rate limit, mock sandbox header | R1, R2, part of R3 | Stops public traffic from hurting the API and closes the same-origin exposure. Small and reversible. |
| **2** | In-memory route table + pub/sub invalidation; batched metrics | R4, R6 (metrics) | Removes Postgres and Elasticsearch from the hot path — the next bottleneck once the process is isolated. |
| **3** | Per-datasource concurrency cap + circuit breaker; response byte cap; mock file bodies to object storage; connection budgeting | R3, R5 | Tenant isolation inside the data plane. |
| **4** | Endpoint versioning + rollback, workspace quotas and metering, SLO dashboards and alerts, auth hardening, per-mock subdomains | R6, R7, R8, R2 follow-up | Enterprise checklist items that build on the earlier phases. |

## 5. Phase 1 — what was built

### Process
- [src/runtime.ts](src/runtime.ts) — `buildRuntimeApp()` and the entrypoint. Serves `/x/*`, `/m/*`, `/healthz`, `/readyz` on `RUNTIME_PORT`.
- `runtimeModules` in [src/modules/runtime-modules.ts](src/modules/runtime-modules.ts) holds the two route plugins. It lives outside [src/modules/index.ts](src/modules/index.ts) so the runtime process does not load every feature module. The API registers them only while `RUNTIME_INLINE` is on ([src/app.ts](src/app.ts)).
- pm2 app `ibrahim-runtime` in [ecosystem.config.cjs](ecosystem.config.cjs); `npm run runtime` for a local standalone run.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `RUNTIME_INLINE` | `true` | The API process also serves `/x/*` and `/m/*`. Stays on until the proxy is cut over, then set to `0` in production. |
| `RUNTIME_PORT` | `3004` | Port the standalone runtime binds. |
| `RUNTIME_PUBLIC_URL` | blank (= `PUBLIC_URL`) | Public origin of the runtime. Endpoint URLs become `https://<workspace>.<host>/x/...`, mock URLs `https://<host>/m/<slug>`. |
| `MOCK_RATE_LIMIT_RPS` | `50` | Requests per second per mock server, fixed 1s window in redis. `0` disables. |

`RUNTIME_INLINE` deliberately defaults to on everywhere, unlike `INGEST_INLINE`. Defaulting it off in production would make a routine deploy drop every customer endpoint until the proxy was changed.

### Behaviour changes
- `/m/*` is rate limited per mock slug, checked before the Postgres lookup. Over the limit answers `429 rate_limited`. Redis being down fails open, as `/x/*` already does.
- While the runtime shares the API's hostname (`RUNTIME_PUBLIC_URL` blank or same host as `PUBLIC_URL`), every mock response carries `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads` and `X-Content-Type-Options: nosniff`, set after the route's own headers so a mock cannot remove them. On a dedicated runtime host the mock's headers are sent as authored.
- `url` / `baseUrl` in endpoint and mock API responses follow `RUNTIME_PUBLIC_URL`.

### Production cutover

1. Deploy. `ibrahim-runtime` starts on `RUNTIME_PORT`; the API still serves both routes, so nothing changes for callers.
2. Point DNS for the runtime domain (and `*.<runtime domain>` for workspace subdomains) at the proxy and issue the wildcard certificate.
3. Proxy: route the runtime domain to `RUNTIME_PORT`. Keep `/x/*` and `/m/*` on the old host pointed at `RUNTIME_PORT` as well, so URLs already handed to customers keep working.
4. Set `RUNTIME_PUBLIC_URL` to the new origin and restart. New URLs shown in the UI use the runtime domain.
5. Set `RUNTIME_INLINE=0` and restart `ibrahim-api`. The API no longer serves the data plane.
6. Rollback at any step: set `RUNTIME_INLINE=1` and point the proxy back at the API port.

### Known limits after Phase 1
- The `in-memory` cache strategy ([cache.ts](src/modules/api-builder/cache.ts)) is per process. With several runtime instances each has its own cache; use the `redis` strategy for a shared one.
- Customer database pools exist once per process, so each extra runtime instance adds connections to every customer database (R5, Phase 3).
- No per-IP limit in the app: the runtime does not set `trustProxy`, so `req.ip` is the proxy. Per-IP limiting belongs at the edge.
- The editor's "Send" for SQL requests still executes in the API process. It is authenticated and low volume.
- [deploy/helm](deploy/helm) and [deploy/docker](deploy/docker) do not define a runtime workload yet.

## 6. Status

| Phase | State |
|---|---|
| 1 — process, domain config, mock limit, sandbox header | Implemented; production cutover (§5) pending |
| 2 — route table, batched metrics | Not started |
| 3 — concurrency cap, breaker, byte cap, connection budget | Not started |
| 4 — versioning, quotas, SLOs, auth hardening | Not started |
