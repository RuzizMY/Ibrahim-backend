# Plan 02 — Data Sources (Connectors) + Secrets Vault

> Backend.md: §5, §3.3, §22.1–3
> Depends on: 01
> Phase: 1

## Goal

CRUD for all connector types with per-type config schemas matching frontend `DEFAULT_FORMS`, secrets vault (AES-256-GCM envelope), test-connection, background health checks, schema introspection feeding sidebar/SQL Discover.

## Status: ✅ DONE (2026-07-05)

20/20 plan tests pass (46 total suite). Live-verified: worker repeatable health jobs fired against real drivers (mongo `connected`, mysql/telegram/bearer real error messages captured, no crashes). Vault put/get/reveal/rotation tested; raw-row ciphertext asserted plaintext-free. Modules: `src/modules/data-sources/` (registry, drivers, pools, introspection, health, dependents, routes), `src/modules/secrets/routes.ts`, `src/lib/vault.ts`, schema `src/db/schema/data-sources.ts` (migration 0001). Deviations/deferrals: no local Docker — ES/mysql introspection paths typecheck-verified only (pg introspection incl. PK/FK tested against platform DB); mongo verified via local mongod. Reveal is session-only Admin+ (mirrors api-token posture). Extensible types (slack/github/...) accept CRUD with passthrough config, no drivers yet. SSRF guards on bearer/webhook URLs → plan 03 (§22.4).

## DB (§5.4)

`data_sources` (UNIQUE(workspace_id, slug), config jsonb non-secret only, status/status_message/last_checked_at), `secrets` (owner_type, owner_id, key, ciphertext bytea, key_version).

## Tasks

### 1. Secrets vault (§3.3, §22.1)
- [ ] `vault.put(ownerType, ownerId, key, plaintext)` / `vault.get(...)` — AES-256-GCM, data-key per secret wrapped by master key (env/KMS), `key_version` column, rotation function re-wrapping data keys.
- [ ] Never serialize plaintext: GET responses mask secret fields as `{ set: true }`.
- [ ] `POST /secrets/:id/reveal` — Admin+ only, audit-logged (§22.2).

### 2. Connector CRUD (§5.1–5.2)
- [ ] Zod config schema per type — must match frontend exactly:
  - elasticsearch: `url, username, indexPrefix, sslVerify` | secrets `password, apiKey`
  - postgresql: `host, port, database, username, sslMode` | secret `password`
  - mysql: `host, port, database, username, ssl` | secret `password`
  - mongodb: `database, authSource, username, ssl` | secrets `uri, password`
  - bearer: `name, baseUrl, headerName, prefix` | secret `token`
  - telegram: `chatId, parseMode, webhookUrl` | secret `botToken`
  - extensible registry for slack/email_smtp/pagerduty/github/gitlab/bitbucket (types only; drivers later plans).
- [ ] `category` derived from type (data | notification | git).
- [ ] Routes: `GET/POST /data-sources`, `GET/PATCH/DELETE /data-sources/:id`, filters `?type=&status=`.
- [ ] DELETE dependency check → 409 with dependents list (workflows, saved searches, datasets, alert rules, endpoints, app installs reference source id). Implement as registry other modules append to.
- [ ] PATCH secrets: absent = keep, `null` = clear, string = replace.
- [ ] Audit: connector create/update/delete (§4.5).

### 3. Test connection + health (§5.2)
- [ ] Driver `ping()` per type: ES `/_cluster/health`, pg/mysql `SELECT 1`, mongo `ping`, bearer `HEAD baseUrl`, telegram `getMe`.
- [ ] `POST /data-sources/:id/test` and `POST /data-sources/test` (pre-save, body config+secrets) → `{ ok, latencyMs, message }`.
- [ ] Background health check: repeatable BullMQ job per source every 60s (configurable) → update status/status_message/last_checked_at. Failures never throw to callers (NFR 7.3).
- [ ] `GET /data-sources/:id/status` → `{ status, lastCheckedAt }`.

### 4. Introspection (§5.3)
- [ ] `GET /data-sources/:id/es/indices` → name, health, docsCount, sizeBytes, updatedAt (`_cat/indices` + prefix filter).
- [ ] `GET /data-sources/:id/sql/schemas` → schemas + table names (information_schema; pg + mysql dialects).
- [ ] `GET /data-sources/:id/sql/tables/:schema/:table` → columns with type, nullable, default, PK/FK/unique, FK references.
- [ ] `GET /data-sources/:id/mongo/collections` → name, count, sizeBytes.

### 5. Connection pooling
- [ ] Per-source lazy pool (pg.Pool / mysql2 pool / MongoClient / ES client) keyed by source id, invalidated on config change, capped size, idle eviction. TLS options honor `sslMode`/`sslVerify`/`ssl` (§22.3).

## Acceptance criteria

- Create each of the 6 types with secrets → GET masks all secret fields; reveal works for admin only + audit row.
- Test-connection against dockerized pg/es/mongo returns `ok:true` with latency; bad password → `ok:false` + driver message, HTTP 200.
- Health job flips status to `error` when container stopped, back to `connected` when restarted; API never 500s meanwhile.
- Introspection returns correct columns incl. PK/FK for a fixture schema.
- DELETE with dependent saved-search → 409 + dependents list.
- Secrets table holds only ciphertext (test reads raw row, asserts no plaintext).
