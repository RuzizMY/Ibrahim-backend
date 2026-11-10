# Ibrahim — Backend Requirements Specification

> **Version:** 1.0
> **Date:** 2026-07-03
> **Status:** Draft — derived from `SYSTEM_REQUIREMENTS.md` v1.0 and the current frontend implementation (all entity shapes below are extracted from existing mock data and TypeScript types in the UI)

Language : TypeScript
Framework : Fastify
ORM : Drizzle
Queue : BullMQ
---

## 1. Purpose & Scope

The frontend is fully built against mock data. This document specifies the backend that replaces every mock array with a real API, adds the execution engines (workflows, alerts, pipelines, deployments), and provides the connector layer that proxies queries to external systems (Elasticsearch, PostgreSQL, MySQL, MongoDB, REST APIs).

**In scope:**
- Platform API (REST, `/api/v1`) + real-time channels (SSE/WebSocket)
- Platform database (system-of-record for all Ibrahim entities)
- Connector/proxy layer for external data sources
- Execution engines: workflow runner, alert evaluator, pipeline runner, deployment manager, state machine engine
- Auth, RBAC, secrets management, audit logging
- Generated APIs: SQL-backed endpoints (API Builder) and model prediction endpoints (Models Registry)

**Out of scope (this version):** billing, multi-region, SSO federation beyond OIDC, mobile clients.

---

## 2. Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                    Ibrahim UI (Next.js 15)                    │
└───────────────┬──────────────────────────────┬───────────────┘
                │ REST /api/v1 (JSON)          │ SSE / WebSocket
                ▼                              ▼
┌──────────────────────────────────────────────────────────────┐
│                       API Gateway Service                     │
│   AuthN (JWT/session) · RBAC · rate limiting · audit hooks   │
├──────────────┬───────────────┬───────────────┬───────────────┤
│  Core API    │  Query Proxy  │ Generated API │  Realtime Hub │
│  (CRUD for   │  (connector   │ (/x/... SQL & │  (run logs,   │
│  all         │  layer: ES,   │ model predict │  alert push,  │
│  entities)   │  SQL, Mongo,  │ endpoints)    │  deploy logs) │
│              │  HTTP)        │               │               │
└──────┬───────┴───────┬───────┴───────┬───────┴───────┬───────┘
       │               │               │               │
       ▼               ▼               ▼               ▼
┌─────────────┐ ┌─────────────┐ ┌──────────────────────────────┐
│ Platform DB │ │ Secrets     │ │        Job / Event Bus        │
│ (PostgreSQL)│ │ Vault (enc  │ │  (Redis Streams or NATS)      │
│             │ │ at rest)    │ └──────┬──────┬──────┬──────────┘
└─────────────┘ └─────────────┘        │      │      │
                                       ▼      ▼      ▼
                          ┌──────────┐ ┌──────────┐ ┌──────────┐
                          │ Workflow │ │  Alert   │ │ Pipeline │
                          │ Runner   │ │ Evaluator│ │ Runner   │
                          │ (Py/Node │ │ (loop,   │ │ (job     │
                          │ sandbox) │ │ indep.   │ │ executor,│
                          │          │ │ of UI)   │ │ Docker)  │
                          └────┬─────┘ └────┬─────┘ └────┬─────┘
                               └──────┬─────┴─────┬──────┘
                                      ▼           ▼
                          ┌──────────────────────────────┐
                          │      Unified Event Store      │
                          │ (Elasticsearch: run history,  │
                          │  logs, alert events, deploys) │
                          └──────────────────────────────┘
```

### 2.1 Service decomposition

| Service | Responsibility | Scaling |
|---|---|---|
| **api** | REST CRUD, auth, RBAC, connector config, generated-API serving | Stateless, horizontal |
| **query-proxy** | Executes queries against external sources using stored credentials; normalizes results | Stateless, horizontal; per-source connection pools |
| **scheduler** | Cron/interval tick source; enqueues workflow runs, alert evaluations, scheduled pipelines | Single leader (leader election), HA standby |
| **workflow-runner** | Executes workflow steps; sandboxed Python/Node transforms | Worker pool, queue-driven |
| **alert-evaluator** | Evaluates alert rules on schedule; manages state transitions, escalation, notification fan-out | Worker pool; **must run independently of UI availability** (NFR 7.3) |
| **pipeline-runner** | CI/CD job execution in ephemeral containers; log streaming | Worker pool per runner node |
| **deploy-manager** | Talks to K8s/Docker/SSH/Vercel/Railway targets; tracks rollouts, health checks, rollbacks | Stateless + target connections |
| **realtime-hub** | SSE/WS fan-out for logs, run status, alert pushes | Stateless, sticky or Redis pub/sub backed |

Monolith-first is acceptable: ship `api` + `scheduler` + one worker binary with role flags, split later. The queue boundary (Redis Streams/NATS) must exist from day one so the split is non-breaking.

### 2.2 Data stores

| Store | Holds |
|---|---|
| **PostgreSQL (platform DB)** | All Ibrahim entities: users, workspaces, connectors, workflows, alert rules, pipelines, deployments, API collections, models, state machines, visualizations, dashboards, installed apps, audit log |
| **Elasticsearch (event store)** | High-volume append-only data: workflow run logs, pipeline logs, alert event history, deployment events, internal platform logs ("observable by default") |
| **Redis** | Queues/streams, schedule locks, cache (generated API caching, session cache), realtime pub/sub |
| **Object storage (S3-compatible)** | Pipeline artifacts, uploaded model files, dashboard PNG exports |

### 2.3 Suggested implementation stack

| Layer | Choice | Rationale |
|---|---|---|
| API service | Node.js (NestJS or Fastify) + TypeScript | Shares types with frontend; team already TS |
| Workers | Node.js + BullMQ (Redis) — or Temporal if durability demands grow | Simple start, upgrade path |
| Transform sandbox | Firecracker/gVisor container per run, or `isolated-vm` (Node) + subprocess (Python) with CPU/mem/time limits | Untrusted user code |
| Pipeline jobs | Docker-in-Docker or Kubernetes Jobs | GitHub Actions parity |
| ORM / migrations | Drizzle or Prisma + SQL migrations | Typed schema |
| API contract | OpenAPI 3.1 generated from code; publish client types to frontend | Single source of truth |

---

## 3. Cross-Cutting Conventions

### 3.1 API conventions

- Base path: `/api/v1`. Generated (user-created) endpoints live under `/x/` to avoid collisions.
- JSON everywhere; `Content-Type: application/json`.
- IDs: `uuid v7` (time-ordered). Frontend mock IDs (`es-prod`, `wf-1`) map to `slug` fields, kept unique per workspace for readability.
- Timestamps: ISO-8601 UTC.
- List endpoints: cursor pagination — `?limit=50&cursor=...` → `{ items: [...], nextCursor: string | null }`.
- Filtering: `?status=active&severity=critical`; sorting: `?sort=-createdAt`.
- Errors (RFC 7807 style):

```json
{
  "error": {
    "code": "connector_unreachable",
    "message": "Elasticsearch node did not respond within 5s",
    "details": { "sourceId": "…", "cause": "ETIMEDOUT" }
  }
}
```

- Every mutating request accepts `Idempotency-Key` header; retries return the original result.
- Workspace scoping: every resource belongs to a workspace. Header `X-Workspace-Id` or path prefix `/api/v1/workspaces/:wid/...` (choose one; spec below omits the prefix for brevity — all routes are workspace-scoped).

### 3.2 Common entity envelope

All entities carry: `id`, `workspaceId`, `createdAt`, `updatedAt`, `createdBy` (user id). Omitted from per-entity schemas below for brevity.

### 3.3 Secret handling

- Secrets never returned in GET responses. API returns `{ "password": { "set": true } }` masks.
- Write with plaintext once; stored via secrets vault (AES-256-GCM envelope encryption, KMS-managed master key).
- Revealing a secret (`POST /secrets/:id/reveal`) requires `Admin+` role and writes an audit log entry (NFR 7.2).

---

## 4. Auth & RBAC

### 4.1 Authentication

- Email + password (argon2id) and OIDC (Google/GitHub) login.
- Session: httpOnly cookie backed by server session (Redis), sliding expiry, configurable timeout (NFR 7.2).
- Programmatic access: **API tokens** — `POST /api-tokens` → token shown once; scoped (see 4.3), hashed at rest, revocable, optional expiry.

### 4.2 Roles (per workspace)

| Role | Capabilities |
|---|---|
| **Owner** | Everything incl. workspace deletion, billing, member role changes |
| **Admin** | Manage members, connectors, secrets reveal, all resources |
| **Editor** | CRUD workflows/alerts/dashboards/pipelines/APIs/models; run/trigger; cannot manage members or reveal secrets |
| **Viewer** | Read-only; may acknowledge alerts assigned to them (configurable) |

### 4.3 Token scopes

`read:*`, `write:workflows`, `run:workflows`, `write:connectors`, `read:alerts`, `write:alerts`, `run:pipelines`, `deploy:*`, `predict:models`, `invoke:apis` — minimum-permission principle (NFR 7.2).

### 4.4 Endpoints

```
POST   /auth/register            { email, password, name }
POST   /auth/login               { email, password } → session cookie
POST   /auth/logout
GET    /auth/me                  → { user, workspaces: [{id, name, role}] }
POST   /auth/oidc/:provider/start | /callback

GET    /workspaces               → list user's workspaces
POST   /workspaces               { name }
GET    /workspaces/:id/members
POST   /workspaces/:id/members   { email, role }
PATCH  /workspaces/:id/members/:userId  { role }
DELETE /workspaces/:id/members/:userId

GET    /api-tokens
POST   /api-tokens               { name, scopes: string[], expiresAt? } → { token } (once)
DELETE /api-tokens/:id
```

### 4.5 Platform DB tables

```sql
users               (id, email uniq, password_hash, name, avatar_url, created_at)
workspaces          (id, name, slug uniq, created_at)
workspace_members   (workspace_id, user_id, role enum(owner,admin,editor,viewer), PK(workspace_id,user_id))
api_tokens          (id, workspace_id, user_id, name, token_hash, scopes text[], last_used_at, expires_at, revoked_at)
sessions            (id, user_id, expires_at, ip, user_agent)   -- or Redis-only
audit_logs          (id, workspace_id, actor_id, action, resource_type, resource_id, metadata jsonb, ip, created_at)
```

Audit-logged actions (minimum): login, secret reveal, connector create/update/delete, member role change, deployment trigger/rollback, alert rule change, token create/revoke, API deploy.

---

## 5. Connectors / Data Sources

Backs `/settings`, `/data-sources`, and the sidebar tree. Frontend types: `ConnectorType`, `DataSourceEntry`, per-type `DEFAULT_FORMS`.

### 5.1 Entity

```ts
DataSource {
  id: string
  slug: string                    // "es-prod"
  name: string                    // display name
  type: "elasticsearch" | "postgresql" | "mysql" | "mongodb" | "bearer" | "telegram"
       // extensible: "slack" | "email_smtp" | "pagerduty" | "github" | "gitlab" | "bitbucket" (§4.2 spec)
  category: "data" | "notification" | "git"     // derived from type
  status: "connected" | "error" | "unknown"     // last health-check result
  statusMessage: string | null
  lastCheckedAt: string | null
  config: Record<string, string>   // non-secret fields, per-type schema below
  // secret fields stored in vault, referenced internally, masked in API responses
}
```

Per-type config fields (must match frontend `DEFAULT_FORMS` exactly):

| Type | Non-secret config | Secret fields |
|---|---|---|
| elasticsearch | `url`, `username`, `indexPrefix`, `sslVerify` | `password`, `apiKey` |
| postgresql | `host`, `port`, `database`, `username`, `sslMode` (disable/allow/prefer/require/verify-full) | `password` |
| mysql | `host`, `port`, `database`, `username`, `ssl` | `password` |
| mongodb | `database`, `authSource`, `username`, `ssl` | `uri`, `password` |
| bearer | `name`, `baseUrl`, `headerName`, `prefix` | `token` |
| telegram | `chatId`, `parseMode` (HTML/MarkdownV2/none), `webhookUrl` | `botToken` |

### 5.2 Endpoints

```
GET    /data-sources                          ?type=&status=
POST   /data-sources                          { slug, name, type, config, secrets }
GET    /data-sources/:id                      (secrets masked)
PATCH  /data-sources/:id
DELETE /data-sources/:id                      409 if referenced by workflows/APIs/apps (return dependents list)
POST   /data-sources/:id/test                 → { ok: boolean, latencyMs, message }   -- Test Connection
POST   /data-sources/test                     { type, config, secrets } → same        -- test-before-save
GET    /data-sources/:id/status               → live indicator { status, lastCheckedAt }
```

Background health check: every 60s per source (configurable), updates `status`; failures set connector status — **never crash callers** (NFR 7.3).

### 5.3 Introspection (feeds sidebar tree, SQL Discover, app installer)

```
GET /data-sources/:id/es/indices              → [{ name, health, docsCount, sizeBytes, updatedAt }]
GET /data-sources/:id/sql/schemas             → [{ name, tables: [name] }]
GET /data-sources/:id/sql/tables/:schema/:table
      → { columns: [{ name, type, nullable, defaultValue, isPrimaryKey,
                      isForeignKey, references?: {table, column}, isUnique }] }
GET /data-sources/:id/mongo/collections       → [{ name, count, sizeBytes }]
```

### 5.4 Platform DB tables

```sql
data_sources  (id, workspace_id, slug, name, type, category, config jsonb,
               status, status_message, last_checked_at, created_by, created_at, updated_at,
               UNIQUE(workspace_id, slug))
secrets       (id, workspace_id, owner_type, owner_id, key, ciphertext bytea, key_version, created_at, updated_at)
```

---

## 6. Query Proxy Layer

All UI data reads from external sources go through the proxy — the browser never holds credentials.

### 6.1 Elasticsearch proxy (Discover, Indices, Health, ES Dashboard, Console)

```
POST /query/es/:sourceId/search
  { index: "logs-*", query: <DSL object> | { kql: string } | { lucene: string },
    from, size, sort, timeRange?: { field: "@timestamp", from, to } }
  → raw ES search response shape (took, hits{total,hits[{_index,_id,_score,_source}]}, aggregations)
     -- frontend Discover/Console already renders this exact shape

POST /query/es/:sourceId/console          -- Dev Tools passthrough
  { method: "GET"|"POST"|"PUT"|"DELETE", path: "/logs-*/_search", body?: object }
  → { status, body }
  -- ALLOWLIST paths: _search, _count, _mapping, _cat/*, _cluster/health, _aggs. Deny
     _delete_by_query, index deletion, _security, snapshot APIs unless role >= Admin.

GET  /query/es/:sourceId/indices          → index list (see 5.3)
GET  /query/es/:sourceId/health           → { status, nodes: { total, master, data },
                                              activeShards, relocating, initializing, unassigned,
                                              diskUsedPct, nodeStats: [{ id, name, cpu, ram, heap }] }
POST /query/es/:sourceId/histogram        { index, query, interval: "1m"|"5m"|"1h", timeRange }
                                          → [{ time, count }]      -- Discover chart
```

KQL/Lucene → DSL translation happens server-side.

### 6.2 SQL proxy (SQL Discover, viz builder, workflow sources)

```
POST /query/sql/:sourceId/execute
  { query: string, params?: any[], maxRows?: number (default 1000, cap 10000), timeoutMs?: number (cap 30000) }
  → { columns: [{ name, type }], rows: any[][], rowCount, truncated: boolean, elapsedMs }

POST /query/sql/:sourceId/mutate          -- SQL Discover row editor (insert/update/delete)
  { statements: [{ type: "insert"|"update"|"delete", schema, table,
                   values?: object, where?: object }] }
  → { applied: number, results: [...] }   -- runs in a single transaction, all-or-nothing
```

Rules: read `execute` requires Viewer+; `mutate` requires Editor+ and is audit-logged. Statement-type validation server-side (no DDL through `mutate`). Per-source connection pool with limits; read queries wrapped in read-only transaction where the driver supports it.

### 6.3 MongoDB proxy

```
POST /query/mongo/:sourceId/find        { collection, filter, projection?, sort?, limit?, skip? }
POST /query/mongo/:sourceId/aggregate   { collection, pipeline: object[] }   -- deny $out/$merge
```

### 6.4 HTTP (bearer) proxy — API Request tool + workflow sources

```
POST /query/http/:sourceId/request
  { method, path, headers?, query?, body? }
  → { status, statusText, headers, body, elapsedMs, sizeBytes }
```

Injects stored bearer token per source config (`headerName`, `prefix`). SSRF guard: resolved target must match the source's `baseUrl` origin; deny private-range redirects.

---

## 7. Saved Searches (Discover)

```ts
SavedSearch {
  id, name, sourceId, indexPattern: string,
  queryLanguage: "kql" | "lucene" | "dsl", queryText: string,
  filters: [{ field, value, negate?: boolean }],
  columns: string[], timeField: string, timeRange: { type: "relative", value: "15m"|"1h"|"6h"|"24h"|"7d" } | { type: "absolute", from, to }
}
```

```
GET/POST /saved-searches        GET/PATCH/DELETE /saved-searches/:id
```

Referenced by workflows as a source option ("Save searches for reuse inside workflows" — spec 3.2).

```sql
saved_searches (id, workspace_id, name, source_id fk→data_sources, index_pattern,
                query_language, query_text, filters jsonb, columns jsonb,
                time_field, time_range jsonb, created_by, created_at, updated_at)
```

---

## 8. Workflow Engine

Frontend shapes: workflow list row (`id, name, description, status, trigger, source, lastRun, lastStatus, action`), builder graph (React Flow), form enums (trigger: schedule/interval/webhook; action: slack/email/webhook/index; transform: python/nodejs).

### 8.1 Entities

```ts
Workflow {
  id, slug, name, description,
  status: "active" | "paused",
  trigger:
    | { type: "schedule", cron: string, timezone: string }
    | { type: "interval", everySeconds: number }
    | { type: "webhook", token: string /* server-generated */ }
    | { type: "alert", alertRuleId: string, on: "fired" | "resolved" },
  source:
    | { type: "datasource", sourceId: string,
        query: { kind: "es", index, dsl } | { kind: "sql", text } | { kind: "mongo", collection, filter } | { kind: "http", method, path } }
    | { type: "saved_search", savedSearchId: string }
    | { type: "none" },
  transform: { language: "python" | "nodejs", code: string,
               timeoutMs: number (default 30000), memoryMb: number (default 256) } | null,
  action:
    | { type: "slack",   sourceId, channel, template: string }
    | { type: "email",   sourceId, to: string[], subject: string, template: string }
    | { type: "telegram",sourceId, template: string }
    | { type: "webhook", url, method, headers, bodyTemplate: string }
    | { type: "index",   sourceId, index: string }           // write results back to ES
    | { type: "k8s",     targetId, operation, payload },
  dryRunDefault: boolean,
  concurrency: { policy: "allow" | "skip" | "queue", max: 1 },
  graph: { nodes: Node[], edges: Edge[] } | null   // React Flow builder layout, opaque to engine
}

WorkflowRun {
  id, workflowId, status: "queued" | "running" | "success" | "error" | "skipped" | "canceled",
  trigger: "schedule" | "interval" | "webhook" | "alert" | "manual" | "dry_run",
  startedAt, finishedAt, durationMs,
  steps: [{ name: "source" | "transform" | "action", status, startedAt, finishedAt,
            inputSummary?: { rowCount }, error?: { message, stack } }],
  output: any (truncated to 256KB), logRef: string   // ES event-store doc pointer
}
```

Template variables: `{{variable}}` resolved against transform output + run metadata (`{{run.id}}`, `{{workflow.name}}`, `{{rows.length}}`, `{{rows.0.field}}`).

### 8.2 Endpoints

```
GET    /workflows                             ?status=&sort=
POST   /workflows
GET    /workflows/:id
PATCH  /workflows/:id
DELETE /workflows/:id
POST   /workflows/:id/enable | /disable       -- active/paused toggle
POST   /workflows/:id/run                     { dryRun?: boolean } → { runId }
POST   /hooks/workflows/:webhookToken         -- external webhook trigger (no session; token auth)

GET    /workflows/:id/runs                    ?status=&limit=&cursor=
GET    /workflows/:id/runs/:runId
GET    /workflows/:id/runs/:runId/logs        → SSE stream or paged log lines
POST   /workflows/:id/runs/:runId/cancel
GET    /workflows/:id/metrics                 → { runs24h, successRate, errorCount, avgDurationMs }
```

### 8.3 Execution semantics

- Scheduler enqueues due runs; workers claim via queue. **A workflow failure must not affect other workflows** (NFR 7.3): per-run isolation, no shared state.
- Transform sandbox: no network by default (opt-in allowlist), no filesystem, CPU/mem/time limits, stdout/stderr captured to run log. Input: `rows` (source result), `ctx` (run metadata). Output: JSON-serializable value passed to action templates.
- **Dry-run**: executes source + transform, **skips action**, records run with `trigger: "dry_run"` and rendered action preview.
- Retry policy per workflow (default: no retry; configurable `retries`, `backoffSeconds`).
- Run history + logs written to event store (ES index `ibrahim-workflow-runs-*`); platform DB keeps run rows for listing/metrics.

### 8.4 Platform DB tables

```sql
workflows      (id, workspace_id, slug, name, description, status, trigger jsonb,
                source jsonb, transform jsonb, action jsonb, graph jsonb,
                concurrency jsonb, retries int, created_by, created_at, updated_at)
workflow_runs  (id, workflow_id, status, trigger, started_at, finished_at,
                duration_ms, steps jsonb, output_ref, error text, created_at)
                -- partition by month; index (workflow_id, created_at desc)
```

---

## 9. Alert Engine

Frontend shape: `id, name, condition, status(active|resolved), severity(critical|warning), triggeredAt` + spec 3.4 (acknowledge, silence, escalation, info severity).

### 9.1 Entities

```ts
AlertRule {
  id, name, description,
  severity: "critical" | "warning" | "info",
  enabled: boolean,
  condition: {
    sourceId: string,
    query: { kind: "es", index, dsl, extract: "count" | { agg: string } }
         | { kind: "sql", text, extract: "scalar" }          // first row, first col
         | { kind: "http", path, extract: { jsonPath: string } },
    operator: ">" | ">=" | "<" | "<=" | "==" | "!=",
    threshold: number,
    forDuration: string,        // "5m" — must breach continuously
    evaluateEvery: string       // "1m"
  },
  channels: [{ sourceId /* telegram|slack|email|webhook connector */, template?: string }],
  escalation: { afterMinutes: number, channels: [...] } | null,   // if unacknowledged
  labels: Record<string,string>
}

Alert {   // an instance/incident of a rule firing
  id, ruleId, status: "active" | "acknowledged" | "resolved",
  severity, value: number, threshold: number,
  triggeredAt, acknowledgedAt?, acknowledgedBy?, resolvedAt?,
  resolutionNote?: string,
  silencedUntil?: string
}
```

### 9.2 Endpoints

```
GET    /alert-rules                     ?enabled=&severity=
POST   /alert-rules
GET    /alert-rules/:id
PATCH  /alert-rules/:id
DELETE /alert-rules/:id
POST   /alert-rules/:id/test            → evaluate now, return { value, wouldFire }

GET    /alerts                          ?status=&severity=&ruleId=   -- alert instances (UI table)
GET    /alerts/:id
POST   /alerts/:id/acknowledge
POST   /alerts/:id/resolve              { note?: string }
POST   /alerts/:id/silence              { until: string }            -- snooze with expiry
GET    /alerts/:id/history              → state-transition timeline + notification log
GET    /alerts/stream                   -- SSE: live alert state changes (topbar bell, overview)
```

### 9.3 Evaluation semantics

- `alert-evaluator` ticks each enabled rule at `evaluateEvery`; queries via query-proxy internals.
- State machine: `ok → pending (breaching, < forDuration) → active → acknowledged → resolved`. Auto-resolve when condition clears (configurable).
- Escalation timer starts at `active`; canceled by acknowledge; fires secondary channels once.
- Silence suppresses notifications, not evaluation.
- Every transition + every notification attempt (success/failure) written to event store. Notification delivery through the same channel connectors as workflow actions, with retry (3×, exponential backoff).
- Alerting runs even if UI/API down (NFR 7.3) — evaluator only needs DB + query-proxy + channels.

### 9.4 Tables

```sql
alert_rules      (id, workspace_id, name, description, severity, enabled,
                  condition jsonb, channels jsonb, escalation jsonb, labels jsonb,
                  created_by, created_at, updated_at)
alerts           (id, rule_id, status, severity, value numeric, threshold numeric,
                  triggered_at, acknowledged_at, acknowledged_by, resolved_at,
                  resolution_note, silenced_until, created_at)
alert_notifications (id, alert_id, channel_source_id, kind enum(fire,escalate,resolve),
                  status enum(sent,failed), error, attempted_at)
```

---

## 10. Dashboards & Visualizations

Frontend types: `VizConfig`, `VizDataset`, `VizSource`, `ChartType` (13 types), `CompareMode`, `GraphMapping`, `QueryMode` (dataset|custom). Currently persisted in localStorage — backend takes over.

### 10.1 Entities

```ts
Dataset {           // saved query producing tabular data (replaces mock VizDataset)
  id, label, sourceId, query: string,
  fields: [{ key, label, kind: "dimension" | "metric" }],
  refreshedAt, cache: { ttlSeconds: number } | null
}

Visualization {     // = frontend VizConfig
  id, name, description?,
  type: "line"|"area"|"bar"|"stacked-bar"|"pie"|"donut"|"scatter"|"radar"|"radial"|"treemap"|"funnel"|"heatmap"|"graph",
  queryMode: "dataset" | "custom",
  datasetId?: string, sourceId?: string, customQuery?: string,
  xKey: string, seriesKeys: string[],
  compare: "overlay" | "side-by-side" | "normalized",
  graph?: { sourceKey, targetKey, labelKey?, valueKey? }
}

Dashboard {
  id, name, description, tags: string[],
  variables: [{ name /* "$host" */, label, source: { type: "static", values: string[] }
                | { type: "query", sourceId, query } , defaultValue }],
  panels: [{ id, title, vizId? , inline?: Visualization,
             layout: { x, y, w, h },
             timeOverride?: TimeRange }],
  refreshInterval: number | null,       // seconds
  timeRange: TimeRange
}
```

### 10.2 Endpoints

```
GET/POST /datasets                  GET/PATCH/DELETE /datasets/:id
POST     /datasets/:id/run          { variables? } → { fields, rows, elapsedMs, fromCache }
POST     /datasets/preview          { sourceId, query } → same        -- viz builder live preview

GET/POST /visualizations            GET/PATCH/DELETE /visualizations/:id
POST     /visualizations/:id/data   { variables?, timeRange? } → { fields, rows }

GET/POST /dashboards                GET/PATCH/DELETE /dashboards/:id
POST     /dashboards/:id/panels/:panelId/data     { variables, timeRange } → panel data
          -- panels fetched individually so the UI loads them IN PARALLEL (NFR 7.1)
GET      /dashboards/:id/annotations   ?from=&to=  → deployment + alert events in range
POST     /dashboards/:id/export       { format: "png" } → { url }     -- async render job
POST     /dashboards/:id/share        → { url, token }               -- read-only share link
GET      /shared/dashboards/:token     -- public read-only fetch (no session)
```

Variable interpolation (`$host`, `$env`) applied server-side into dataset queries with strict escaping per source kind (SQL: bound params; ES: term injection into DSL — never string concat).

### 10.3 Relationship graph (`/visualize/graph`)

Graph nodes/edges (`VizGraphNode`, `VizGraphEdge`) are **derived**, not stored: `GET /topology/graph` builds nodes from data sources, indices, dashboards, alert rules, services, and edges from references (workflow→source, viz→dataset→source, alert→source, installed app→source). Cache 60s.

### 10.4 Tables

```sql
datasets        (id, workspace_id, label, source_id, query text, fields jsonb, cache jsonb, ...)
visualizations  (id, workspace_id, name, description, type, query_mode, dataset_id,
                 source_id, custom_query, x_key, series_keys jsonb, compare, graph jsonb, ...)
dashboards      (id, workspace_id, name, description, tags text[], variables jsonb,
                 panels jsonb, refresh_interval, time_range jsonb, share_token, ...)
```

---

## 11. Observe (Service Metrics)

Frontend shapes: `ServiceDef` / `ServiceConfig` (status healthy/degraded/critical, uptime, requestRate, errorRate, p95Latency, cpuPct, memPct), time ranges 15m–7d, timeseries `{time, value, p50?, p95?, p99?}`.

### 11.1 Model

```ts
MonitoredService {
  id, slug, name, description, env: "production" | "staging",
  team: string,
  scrape: { type: "prometheus", url: string, intervalSeconds: number, auth?, mapping: {...} }
        | { type: "promql", url: string, intervalSeconds: number, auth?, mapping: {...} }
        | { type: "elasticsearch", sourceId, index, timeField, intervalSeconds, mapping: {...} },
  // mapping: metricKey -> series __name__ (prometheus) | PromQL expression (promql) | numeric field (elasticsearch)
  // auth: { type: "none" | "bearer" | "basic" } — token/password vaulted, never stored in the config
  slo: { p95LatencyMs: number, errorRatePct: number, uptimePct: number },
  retentionDays: number
}
```

Status is computed: `critical` if error budget exhausted or scrape failing; `degraded` if SLO breached in window; else `healthy`.

### 11.2 Endpoints

```
GET/POST /services                 GET/PATCH/DELETE /services/:id
GET      /services/:id/summary     ?range=15m|1h|6h|24h|7d
         → { status, uptime, requestRate, errorRate, p95Latency, cpuPct, memPct, errorBudget: "healthy"|"burning" }
GET      /services/:id/metrics/:metric   ?range=&step=
         metric ∈ cpu|memory|requests|errors|latency|connections
         → [{ time, value, p50?, p95?, p99? }]
GET      /services/:id/events      ?range=   → deploys + alerts touching this service
```

Metric storage: scrape results into event store (ES datastream `ibrahim-metrics-*`) or Prometheus remote-read passthrough — decision gate: if most sources are Prometheus, passthrough; else ES datastream. Downsampling for 7d+ views.

```sql
monitored_services (id, workspace_id, slug, name, description, env, team,
                    scrape jsonb, slo jsonb, retention_days, ...)
```

---

## 12. CI/CD Pipelines

Frontend shapes (pipelines page): `Project`, `Commit`, `Deployment` (Vercel-style), `Domain`, `FirewallRule`, analytics series, deploy logs. Spec 3.6 adds YAML pipelines, secrets, branch rules.

### 12.1 Entities

```ts
GitConnection { id, provider: "github" | "gitlab" | "bitbucket",
                authType: "oauth" | "pat", accountLogin, scopes[] }   // token in vault

Project {
  id, slug, name,
  gitConnectionId, repo: "org/name", defaultBranch: string,
  framework: string | null,              // autodetected: nextjs, node, vite, astro, go, python
  pipelineSource: { type: "yaml", path: ".ibrahim/pipeline.yml" } | { type: "visual", definition: PipelineDef },
  branchRules: [{ pattern: "main", environment: "production", autoDeploy: boolean }],
  envVars: scoped per environment (see §13),
  team: string
}

PipelineDef {      // GitHub Actions-compatible subset
  triggers: { push?: { branches: string[] }, pullRequest?: {}, tags?: string[],
              schedule?: { cron }[], manual: boolean },
  jobs: [{ id, name, runsOn: string, needs: string[],
           steps: [{ name, uses?: "checkout"|"setup-node"|"docker-build"|..., run?: string,
                     env?: Record<string,string>, with?: Record<string,any> }] }]
}

PipelineRun {
  id, projectId, number: int,
  trigger: "push" | "pr" | "tag" | "manual" | "schedule",
  commit: { sha, shortSha, message, author, authorAvatar, branch },
  status: "queued" | "building" | "ready" | "error" | "canceled",   // matches frontend DeployStatus
  jobs: [{ id, name, status, startedAt, finishedAt,
           steps: [{ name, status, exitCode?, startedAt, finishedAt }] }],
  startedAt, finishedAt, durationMs, artifactRefs: string[]
}

Domain       { id, domain, projectId, branch, status: "active"|"pending"|"error",
               sslStatus: "issued"|"pending"|"failed", verificationRecord, addedAt }
FirewallRule { id, name, matchType: "ip"|"country"|"path"|"ua", matchValue,
               action: "block"|"allow"|"challenge", active: boolean, hits: bigint, createdAt }
```

### 12.2 Endpoints

```
-- Git connections
GET/POST /git-connections            DELETE /git-connections/:id
GET      /git-connections/:id/repos  ?search=      -- list repos for project creation

-- Projects
GET/POST /projects                   GET/PATCH/DELETE /projects/:id
GET      /projects/:id/commits       ?branch=&limit=      -- proxied from git provider, with run status per commit
GET      /projects/:id/branches

-- Runs
GET      /projects/:id/runs          ?status=&branch=
POST     /projects/:id/runs          { branch?, sha? }     -- manual dispatch
GET      /runs/:runId
POST     /runs/:runId/cancel
POST     /runs/:runId/retry
GET      /runs/:runId/logs           -- SSE: { jobId, stepId, stream: "stdout"|"stderr", line, t }
GET      /runs/:runId/artifacts      → [{ name, sizeBytes, url }]
GET      /projects/:id/badge.svg     ?branch=              -- status badge, public

-- Webhooks in (git provider → Ibrahim)
POST     /hooks/git/:provider/:projectToken     -- push/PR/tag events, HMAC-verified

-- Domains & firewall
GET/POST /projects/:id/domains       DELETE /domains/:id   POST /domains/:id/verify
GET/POST /firewall-rules             PATCH/DELETE /firewall-rules/:id

-- Analytics (traffic)
GET /projects/:id/analytics/summary    ?range=7d|30d|90d → { visitors, pageviews, bounce }
GET /projects/:id/analytics/timeseries ?range=           → [{ day, visitors, pageviews }]
GET /projects/:id/analytics/pages | /referrers | /devices | /geo   ?range=
```

### 12.3 Execution semantics

- Runner executes jobs in ephemeral Docker containers (image per `runsOn`); workspace checkout via provider token; job DAG via `needs`.
- Log lines streamed to realtime-hub (SSE) **and** appended to event store; latency target < 1s (NFR 7.1).
- Built-in steps: `checkout`, `setup-node`, `setup-python`, `install`, `test`, `build`, `docker-build`, `docker-push`, `deploy` (calls Deployment Manager §13 on success).
- Secrets (§13.4) injected as env vars, masked in logs (regex scrub of secret values).
- Concurrency: per-project limit; PR runs cancelable by newer push (auto-cancel option).

### 12.4 Tables

```sql
git_connections (id, workspace_id, provider, auth_type, account_login, scopes text[], ...)
projects        (id, workspace_id, slug, name, git_connection_id, repo, default_branch,
                 framework, pipeline_source jsonb, branch_rules jsonb, team, webhook_token, ...)
pipeline_runs   (id, project_id, number, trigger, commit jsonb, status,
                 jobs jsonb, started_at, finished_at, duration_ms, ...)  -- partition by month
domains         (id, workspace_id, project_id, domain uniq, branch, status, ssl_status, ...)
firewall_rules  (id, workspace_id, name, match_type, match_value, action, active, hits bigint, ...)
analytics_events(...)   -- or ClickHouse/ES datastream if volume demands
```

---

## 13. Deployment Manager

Spec 3.7. Consumes pipeline success events; owns environments, env vars, rollbacks.

### 13.1 Entities

```ts
DeployTarget {
  id, name,
  type: "kubernetes" | "docker_swarm" | "ssh" | "vercel" | "railway",
  config: per-type (kubeconfig ref, ssh host/user/keyRef, vercel/railway token ref + project)
}

Service {          // deployable unit
  id, slug, name, projectId?,          // link to CI project if built here
  targetId, strategy: "rolling" | "blue_green" | "canary",
  canary?: { steps: [{ weightPct, holdMinutes }] },
  healthCheck: { type: "http", path, port, intervalSeconds, failureThreshold } | { type: "tcp", port } | null
}

Deployment {
  id, serviceId, environment: "dev" | "staging" | "production",
  version: string, commitSha: string,
  status: "pending" | "in_progress" | "healthy" | "unhealthy" | "rolled_back" | "failed",
  strategy, triggeredBy: { kind: "pipeline", runId } | { kind: "manual", userId } | { kind: "rollback", fromDeploymentId },
  startedAt, finishedAt, logRef
}

EnvVar { id, serviceId, environment, key, isSecret: boolean, updatedAt }   // value in vault if secret
```

### 13.2 Endpoints

```
GET/POST /deploy-targets            PATCH/DELETE /deploy-targets/:id   POST /deploy-targets/:id/test
GET/POST /services-deploy           (CRUD; namespaced to avoid clash with §11 monitored services)
GET      /services-deploy/:id/timeline    → per-environment: which commit is live where
POST     /services-deploy/:id/deploy      { environment, version, commitSha } → { deploymentId }
GET      /deployments                     ?serviceId=&environment=&status=
GET      /deployments/:id                 + GET /deployments/:id/logs (SSE)
POST     /deployments/:id/rollback        → creates new Deployment with fromDeploymentId
GET/PUT  /services-deploy/:id/env-vars    ?environment=    (bulk upsert; secret values write-only)
GET      /events/deployments              ?from=&to=&serviceId=   -- feeds dashboard annotations (§10)
```

### 13.3 Semantics

- Health-check monitor marks deployment `unhealthy` on readiness failure past threshold; canary/blue-green auto-rollback option.
- Every deployment emits an event to the event store → dashboard annotations + Observe events.
- Rollback = redeploy of previous artifact/version, one click, Editor+ role, audit-logged.

### 13.4 Secrets for pipelines/deployments

```
GET/POST /secret-groups              scoped: workspace | project | service
PUT      /secret-groups/:id/keys     { key, value }   -- write-only
DELETE   /secret-groups/:id/keys/:key
```

Values injected at run/deploy time; never readable via API.

---

## 14. Infrastructure Management

Spec 3.8. Agent-based or SSH/K8s-API pull.

### 14.1 Model & endpoints

```ts
Node { id, hostname, ip, os, arch, cpuCores, memMb, diskGb,
       roleTags: string[], agentVersion?, lastSeenAt,
       status: "online" | "offline" | "degraded",
       cloud?: { provider, instanceType, region, hourlyCostUsd } }
```

```
GET/POST /infra/nodes                PATCH/DELETE /infra/nodes/:id
GET      /infra/nodes/:id/metrics    ?range=&metric=cpu|memory|disk|network → timeseries
GET      /infra/nodes/:id/containers → [{ id, name, image, status, cpuPct, memMb, restarts }]
GET      /infra/nodes/:id/logs       ?unit=|container=   -- SSE stream
POST     /infra/nodes/:id/terminal   → { wsUrl, sessionToken }   -- WebSocket SSH bridge; Admin+; session recorded to audit
GET      /infra/cost                 ?range= → per-node + total estimate

-- Kubernetes
GET /infra/k8s/:targetId/namespaces | /pods?namespace= | /deployments?namespace= | /events?namespace=
```

Node metrics ingested by lightweight agent (push, 15s interval) into event store; terminal bridge audits start/stop + optionally full session recording.

---

## 15. API Builder (Generated Endpoints)

Frontend types: `ApiCollection`, `ApiFolder`, `ApiRequest` (http | sql source), `EndpointConfig` (auth jwt/keycloak, cache in-memory/redis, CORS, deployment). Two concerns: (a) Postman-like request tool, (b) deploying SQL queries as live endpoints.

### 15.1 Persistence (request tool)

```
GET/POST /api-collections                     PATCH/DELETE /api-collections/:id
POST     /api-collections/import              { format: "postman", data } → collection
-- items (folders/requests) managed via
PUT      /api-collections/:id/items           full-tree replace (matches frontend editing model)
POST     /api-requests/:id/send               -- executes via HTTP proxy (§6.4 rules; explicit target allowed
                                              -- with SSRF guard: deny private ranges unless workspace-allowlisted)
```

### 15.2 Deployed endpoints

```ts
DeployedEndpoint {
  id, requestId, path: string,          // e.g. "/x/top-users"
  method: HttpMethod,
  source: { kind: "sql", datasourceId, query,
            params: [{ name, in: "query"|"path", type, required }] },
  auth: { mode: "none" }
      | { mode: "jwt", algorithm: "HS256"|"RS256"|"ES256", issuer?, audience?, secretRef }
      | { mode: "keycloak", url, realm, clientId, requiredRole? },
  cache: { enabled, ttlSeconds, strategy: "in-memory"|"redis", varyByQuery, varyByAuth },
  cors: { origins, methods[], headers, credentials, maxAgeSeconds },
  environment: "production" | "staging",
  status: "not-deployed" | "deploying" | "deployed",
  url: string    // https://<workspace>.ibrahim.app/x/top-users
}
```

```
POST   /endpoints                    { requestId, path, ...config } → deploy
GET    /endpoints                    GET/PATCH /endpoints/:id
POST   /endpoints/:id/undeploy
GET    /endpoints/:id/stats          → { requests24h, p95Ms, cacheHitPct, errors }

-- Runtime (public, separate router):
ANY    /x/:path                      -- auth per config → SQL via query-proxy with bound params
                                     -- → cache layer → JSON response
```

SQL params bound only (`:param` → placeholders); reject queries with interpolated params. Per-endpoint rate limit (default 100 rps, configurable).

### 15.3 Tables

```sql
api_collections    (id, workspace_id, name, items jsonb, ...)
deployed_endpoints (id, workspace_id, request_ref jsonb, path, method, source jsonb,
                    auth jsonb, cache jsonb, cors jsonb, environment, status, ...,
                    UNIQUE(workspace_id, method, path))
```

---

## 16. Models Registry & Prediction API

Frontend types: `RegisteredModel`, `ModelSource` (upload/path/provider), `SchemaField`, endpoint convention `/api/v1/models/{slug}/predict`.

### 16.1 Endpoints

```
GET/POST /models                     GET/PATCH/DELETE /models/:id
POST     /models/uploads             multipart → { uploadRef }        -- model file to object storage
POST     /models/:id/versions        { version, source }              -- version history
POST     /models/:id/enable-api | /disable-api
GET      /models/:id/stats           → { predictions24h, p95LatencyMs, errorRate }

-- Runtime:
POST     /models/:slug/predict       Bearer token (scope predict:models)
  body validated against model.inputs SchemaField[]
  → { outputs: {...}, model: "<slug>@<version>", latency_ms }         -- matches frontend sample
```

### 16.2 Serving semantics

- `provider` models: server-side proxy to OpenAI/Anthropic/HF/Replicate/Bedrock/Vertex with stored credentials (vault); request/response mapped via input/output schemas.
- `upload`/`path` models: phase 2 — dedicated inference worker (ONNX Runtime / llama.cpp for gguf); until then `status: "ready"` requires provider kind, others `deploying`/queued.
- Input validation: reject unknown fields, enforce `required`, type-check per `FieldType`; binary fields (`image|audio|video|file`) accepted as base64 or multipart.
- Per-model rate limits + prediction logging (event store) with payload sampling (not full bodies by default — PII).

```sql
models          (id, workspace_id, slug uniq(ws), name, description, task, version,
                 source jsonb, inputs jsonb, outputs jsonb, api_enabled, status, ...)
model_versions  (id, model_id, version, source jsonb, created_at)
```

---

## 17. State Machine Engine

Frontend types: `StateData` (initial/normal/final), `TransitionData` (event, conditions AND/OR, operators `== != > >= < <= contains exists`), `TransitionAction` (sql/webhook/workflow).

### 17.1 Entities

```ts
StateMachine {
  id, slug, name, description,
  definition: {
    states: [{ id, label, kind: "initial"|"normal"|"final", description,
               entryActions: TransitionAction[] }],
    transitions: [{ id, from, to, event: string,
                    conditionLogic: "AND"|"OR",
                    conditions: [{ field, operator, value }],
                    actions: TransitionAction[] }]
  },
  layout: { nodes, edges },      // React Flow positions, opaque
  status: "active" | "paused"
}

MachineInstance {
  id, machineId, businessKey: string,      // e.g. order id
  currentState: string, context: Record<string, any>,
  status: "running" | "completed" | "failed",
  history: [{ from, to, event, at, conditionsEvaluated, actionsRun }]
}

TransitionAction =
  | { type: "sql",      sourceId, query }               // params from event payload/context
  | { type: "webhook",  method, url, body }
  | { type: "workflow", workflowId }                    // triggers §8 workflow run
```

### 17.2 Endpoints

```
GET/POST /state-machines             GET/PATCH/DELETE /state-machines/:id
POST     /state-machines/:id/validate       → { ok, errors: ["unreachable state: X", "no initial state"] }

POST     /state-machines/:id/instances       { businessKey, context? } → instance at initial state
GET      /state-machines/:id/instances       ?state=&status=
GET      /instances/:id                      + history
POST     /instances/:id/events               { event: "payment.confirmed", payload }
         → evaluates transitions from currentState matching event,
           checks conditions against payload+context, executes actions, moves state
POST     /hooks/state-machines/:machineToken { businessKey, event, payload }   -- external event ingress
```

Semantics: event delivery is transactional per instance (row lock) — no concurrent double-transitions; condition fields resolve from `payload.*` then `context.*`; actions run post-commit via queue (at-least-once, action idempotency keys); all transitions logged to event store.

```sql
state_machines    (id, workspace_id, slug, name, description, definition jsonb,
                   layout jsonb, status, webhook_token, ...)
machine_instances (id, machine_id, business_key, current_state, context jsonb,
                   status, created_at, updated_at, UNIQUE(machine_id, business_key))
machine_history   (id, instance_id, from_state, to_state, event, payload jsonb,
                   actions_result jsonb, created_at)
```

---

## 18. Applications Marketplace (Installable Schemas)

Frontend: `InstallableApp` (6 apps with full DDL catalogs — core-banking, crm, inventory, hr-payroll, ecommerce, helpdesk), `InstalledApp` (appId, dataSourceId, schemaName), `ThirdPartyApp` connections.

### 18.1 Endpoints

```
GET  /apps/catalog                       → installable apps + table defs (server-owned catalog, versioned)
GET  /apps/catalog/:appId/ddl            ?dialect=postgresql|mysql → generated SQL preview
POST /apps/install                       { appId, dataSourceId, schemaName }
     → async job: create schema, run DDL in dependency order, verify; returns { installId, jobId }
GET  /apps/installs                      → [{ appId, dataSourceId, dataSourceName, schemaName, installedAt, status }]
DELETE /apps/installs/:id                { dropSchema: boolean }   -- Admin+, confirmation, audit-logged
POST /apps/installs/:id/upgrade          -- catalog version migrations

-- Third-party connections reuse §5 data sources with types slack|stripe|github|telegram|twilio|sendgrid|salesforce|whatsapp
```

DDL generation server-side from the catalog `TableDef`/`ColumnDef` model (single source of truth — the frontend copy in `lib/applications.ts` becomes a fetch). Install runs through query-proxy with DDL allowed only for this flow, wrapped in transaction where dialect permits.

```sql
app_installs (id, workspace_id, app_id, app_version, data_source_id, schema_name,
              status enum(installing,installed,failed,removed), error, installed_at)
```

---

## 19. Overview Dashboard Aggregation

Backs `/` page: cluster health across ES connections, totals, error rate 24h, recent alerts.

```
GET /overview
→ {
    clusters: [{ sourceId, name, health: "green"|"yellow"|"red" }],
    aggregateHealth: "green"|"yellow"|"red",
    totalIndices: number, totalDocs: number, activeNodes: number,
    errorRate24h: number,
    errorRateSeries: [{ time, value }],       // 24h buckets
    recentAlerts: [{ id, name, severity, status, triggeredAt }],   // top 5 active
    counts: { workflowsActive, pipelinesRunning, deploymentsToday, servicesUnhealthy }
  }
```

Server-side fan-out to each ES source in parallel with per-source timeout (2s); failed sources reported as `health: "red"` with reason, never blocking the response (NFR 7.3). Poll-friendly: `Cache-Control: max-age=15`.

---

## 20. Real-time Channels

| Channel | Transport | Payload |
|---|---|---|
| `alerts` | SSE `/alerts/stream` | alert state transitions (topbar bell, alerts table live update) |
| `workflow-run:{id}` | SSE | step status + log lines |
| `pipeline-run:{id}` | SSE | job/step status + log lines (< 1s latency, NFR 7.1) |
| `deployment:{id}` | SSE | rollout progress + health |
| `node-terminal:{sessionId}` | WebSocket | bidirectional SSH bridge |
| `notifications` | SSE `/notifications/stream` | user-facing toasts (deploy finished, workflow failed) |

SSE via realtime-hub backed by Redis pub/sub; `Last-Event-ID` resume supported; auth via session cookie or `?token=` (short-lived signed ticket from `POST /realtime/ticket`).

---

## 21. Internal Observability ("observable by default")

- Every engine writes structured events to the event store: `ibrahim-events-*` datastream with `{ @timestamp, workspaceId, kind, resourceType, resourceId, actor, payload }`.
- These indices are auto-registered as a built-in read-only Elasticsearch source (`ibrahim-internal`) in every workspace → platform activity is searchable in Discover with zero extra work.
- API service exposes `/healthz` (liveness), `/readyz` (DB+Redis+queue checks), `/metrics` (Prometheus) per service.
- Structured JSON logs; trace propagation (OpenTelemetry) across api → queue → workers.

---

## 22. Security Requirements (consolidated)

1. Credentials AES-256-GCM encrypted at rest; master key in KMS; key rotation supported (`key_version` column).
2. Secrets write-only via API; reveal is Admin+, audit-logged (spec 4.3 / NFR 7.2).
3. All connector egress over TLS; `sslVerify`/`sslMode` honored per source config.
4. SSRF protection on all user-supplied URLs (webhook actions, HTTP proxy, bearer sources): DNS-resolve check against private ranges, no redirect-following to private ranges, workspace-level allowlist override.
5. SQL: bound parameters only in generated endpoints and alert/workflow queries; `mutate` restricted to DML; DDL only via app installer path.
6. Transform code sandbox: no ambient network/filesystem, resource limits, per-run isolation.
7. Pipeline log secret-scrubbing; secrets never in run output stored to event store.
8. Rate limiting: per-token and per-IP on public surfaces (`/x/*`, `/models/*/predict`, webhook ingress); HMAC verification on git webhooks.
9. RBAC enforced at service layer (route guard) **and** row level (workspace_id on every query).
10. Audit log immutable (append-only, no delete endpoint).

---

## 23. Non-Functional Targets (backend-specific)

| Concern | Target |
|---|---|
| CRUD API p95 | < 150ms |
| Query-proxy overhead (vs direct source) | < 50ms added |
| Log/run streaming latency | < 1s end-to-end |
| Dashboard panel fan-out | parallel, per-panel timeout 10s |
| Scheduler tick accuracy | ± 5s of cron time |
| Alert evaluation lag | < evaluateEvery + 10s |
| Workflow throughput (initial) | 100 concurrent runs / workspace cluster |
| Availability | api 99.9%; alert-evaluator independent of api uptime |
| Backups | platform DB PITR; event store snapshots daily |

---

## 24. Delivery Phases

**Phase 1 — Foundation (replaces mocks with real reads):**
Auth + workspaces + RBAC · data sources CRUD + test + secrets vault · query-proxy (ES + SQL) · introspection · Overview aggregation · saved searches. *Frontend switch: settings, sidebar tree, discover, indices, health, console, sql/discover go live.*

**Phase 2 — Automation:**
Workflow engine (schedule/interval/webhook, transform sandbox, actions telegram/webhook/index, dry-run) · alert rules + evaluator + acknowledge/silence/escalation · realtime hub (alerts + run streams) · datasets/visualizations/dashboards persistence + panel data API.

**Phase 3 — Delivery:**
Git connections + projects + pipeline runner + log streaming + badges · deployment manager (K8s + SSH targets first, rollback, env vars, annotations) · domains + firewall (if edge-hosting pursued) · secret groups.

**Phase 4 — Platform surface:**
API builder deployed endpoints (`/x/*`, jwt/keycloak auth, redis cache) · models registry provider-proxy predictions · state machine engine + instances · applications installer (DDL jobs) · Observe scraping + SLO status.

**Phase 5 — Infra & polish:**
Node agent + metrics ingest · browser SSH terminal · K8s views · cost estimation · self-hosted model serving (onnx/gguf) · dashboard PNG export + share links · Slack/Email/PagerDuty channels.

---

## 25. Open Decisions

| # | Decision | Options | Lean |
|---|---|---|---|
| 1 | Worker framework | BullMQ vs Temporal | BullMQ now; Temporal if workflow durability/long-running steps needed |
| 2 | Metrics store for Observe | ES datastream vs Prometheus remote | ES datastream (already core dependency) |
| 3 | Pipeline analytics store | Postgres vs ClickHouse | Postgres until > ~5M events/day |
| 4 | API framework | NestJS vs Fastify+zod | Fastify + zod + openapi generation (lighter) |
| 5 | Generated endpoint hosting | same api process vs isolated runtime | separate router in api process, isolate at Phase 4 if load demands |
| 6 | Two `TableDef`/`ColumnDef` models (applications vs sql-discover) | unify | unify on the richer `lib/applications.ts` shape; sql-discover consumes introspection API (§5.3) |
