# Ibrahim Service — API Documentation

> Internal control-plane API for the Ibrahim platform: workspaces, data sources, query proxy,
> saved searches, observability, workflows, alerts, dashboards, pipelines (CI/CD + edge),
> deployments, an API builder, an ML model registry, state machines, an app marketplace, and
> infrastructure management.
>
> **Stack:** Fastify 5 · Drizzle ORM (Postgres) · Redis (sessions, rate-limit, idempotency, realtime) · Zod validation · BullMQ workers.

- **Base URL:** `/api/v1` (all endpoints below are under this prefix **unless marked "root-mounted"**).
- **OpenAPI spec:** `GET /api/v1/openapi.json` (generated live via `@fastify/swagger`).
- **Root-mounted (no `/api/v1` prefix):** health/ops (`/healthz`, `/readyz`, `/metrics`),
  shared dashboards (`/shared/dashboards/*`), and API-builder runtime endpoints (user-defined).

---

## 1. Authentication

Two credential types resolve into the same `req.auth` context (`onRequest` hook):

| Method | How | Carries |
|--------|-----|---------|
| **Session cookie** | `Cookie: ibrahim_sid=<sid>` (set by `/auth/login`, `/auth/register`, OIDC) | user identity; workspace role governs authorization |
| **API token** | `Authorization: Bearer ibr_<token>` | user identity **bound to one workspace** + a fixed **scope** set |

- Session cookies: `httpOnly`, `SameSite=Lax`, `Secure` in production. Sessions stored in Redis.
- API tokens: SHA-256 hashed at rest; support `expiresAt` and revocation; `lastUsedAt` updated best-effort.
- A token is valid for **exactly one workspace** — using it against a different `X-Workspace-Id` → `403`.

## 2. Workspace scoping

Almost every resource is workspace-scoped. Select the workspace with the header:

```
X-Workspace-Id: <workspace-id>
```

- Required on any route guarded by `requireRole(...)`. Missing it → `400 workspace_required`.
- Non-membership is reported as `404 not_found` (existence is not leaked).

## 3. Authorization (roles + scopes)

**Roles** (ascending): `viewer` < `editor` < `admin` < `owner`. Route guards state a *minimum* role.

**Scopes** apply to **API tokens only** (session auth is governed purely by role). Scope format is
`read:<domain>` / `write:<domain>`. Wildcards: `<domain>:*`, and `read:*` satisfies any `read:` scope.

Common per-module guard pairing (what "Auth" lines below reference):

| Guard | Role | Scope |
|-------|------|-------|
| `read`  | viewer | `read:<domain>` |
| `write` | editor | `write:<domain>` |
| `admin` | admin  | `write:<domain>` |

Domains: `connectors`, `alerts`, `workflows`, `pipelines`, `deployments`, `models`, `infra`,
`endpoints`, `api-catalog`, `apps`, `observe`, `dashboards`, plus the search/dataset/visualization domains per module.

## 4. Request conventions

- **Content type:** `application/json` for bodies (multipart for model/upload endpoints where noted).
- **Idempotency:** every mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) accepts an
  `Idempotency-Key` header. Retries with the same key replay the original response (24h TTL).
  Same key + different payload → `409 idempotency_key_reuse`.
- **Rate limiting:** opt-in per route. API-token requests share one bucket per token; others key by IP.
  Login is throttled 10/min per `IP+email`.

## 5. Pagination

List endpoints are cursor-paginated.

- **Query:** `limit` (default `50`, max `200`), `cursor` (opaque, from previous page).
- **Response:** `{ "items": [...], "nextCursor": "<opaque>" | null }`.
- Cursor encodes `(createdAt, id)` of the last row; results are `(created_at, id)` descending.
- A malformed cursor → `400 invalid_cursor`.

## 6. Error envelope

All errors share one shape:

```json
{ "error": { "code": "string", "message": "human readable", "details": { } } }
```

| Status | Representative codes |
|--------|----------------------|
| 400 | `validation_error`, `bad_request`, `invalid_cursor`, `workspace_required` |
| 401 | `unauthorized` |
| 403 | `insufficient_role`, forbidden token workspace/scope |
| 404 | `not_found` |
| 409 | `idempotency_key_reuse`, `email_taken`, other conflict codes |
| 429 | `rate_limited` |
| 500 | `internal_error` |

`validation_error` responses include `details.issues` (Zod issue array).

---

# Endpoints

**Contents**

- **Identity & access:** [Authentication](#authentication) · [Workspaces](#workspaces) · [API Tokens](#api-tokens) · [Secrets](#secrets)
- **Data:** [Data Sources](#data-sources) · [Query Proxy](#query-proxy) · [Saved Searches](#saved-searches) · [Datasets](#datasets)
- **Visualization:** [Visualizations](#visualizations) · [Dashboards](#dashboards) · [Shared Dashboards](#shared-dashboards-public-mounted-at-root--no-apiv1-prefix)
- **Observability:** [Observe](#observe) · [Overview](#overview) · [Topology](#topology) · [Alerts](#alerts) · [Realtime](#realtime)
- **Automation:** [Workflows](#workflows) · [State Machines](#state-machines)
- **CI/CD & edge:** [Pipelines](#pipelines) · [Pipelines — Git](#pipelines--git) · [Pipelines — Edge/Analytics](#pipelines--edgeanalytics) · [Pipelines — Webhooks](#pipelines--webhooks)
- **Delivery:** [Deployments](#deployments) · [Apps (Marketplace)](#apps-marketplace)
- **API Builder:** [API Builder](#api-builder) · [Runtime endpoints](#api-builder--runtime-user-defined-endpoints)
- **ML:** [Models](#models)
- **Infra & ops:** [Infra](#infra) · [Cloud Accounts](#cloud-accounts) · [Health & Ops](#health--ops)

---

### Authentication

#### `POST /api/v1/auth/register`
Create a new user account plus a personal workspace (owner membership) and start a session.
- **Auth:** public/none
- **Path params:** none
- **Query:** none
- **Body:** `email` — string (email), `password` — string (8–200 chars), `name` — string (1–120 chars)
- **Response:** `201` `{ user: { id, email, name } }`
- **Notes:** Sets `ibrahim_sid` session cookie (httpOnly, sameSite=lax, secure in prod). Argon2id-hashes the password. Auto-creates a workspace named `"<name>'s workspace"` with the user as owner. Writes `auth.register` audit event. `409 email_taken` if the email already exists.

#### `POST /api/v1/auth/login`
Authenticate with email/password and start a session.
- **Auth:** public/none
- **Path params:** none
- **Query:** none
- **Body:** `email` — string (email), `password` — string (8–200 chars)
- **Response:** `200` `{ user: { id, email, name } }`
- **Notes:** Sets `ibrahim_sid` session cookie. Rate limited to 10 requests/minute keyed per `ip:email`. `401` on unknown user or bad password (same message, no user enumeration). Writes `auth.login` audit event against the user's first workspace membership (if any).

#### `POST /api/v1/auth/logout`
End the current session.
- **Auth:** public/none (acts on the `ibrahim_sid` cookie if present)
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `200` `{ ok: true }`
- **Notes:** Destroys the Redis session for the cookie and clears the `ibrahim_sid` cookie. No-op safe if no session cookie is set.

#### `GET /api/v1/auth/me`
Return the authenticated user and all their workspace memberships.
- **Auth:** session only (`app.requireAuth`; also accepts a bearer token)
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `200` `{ user: { id, email, name, avatarUrl, preferences }, workspaces: [{ id, name, slug, role }] }`
- **Notes:** `401` if the resolved user no longer exists.

#### `PATCH /api/v1/auth/me/preferences`
Update the caller's own per-user preferences.
- **Auth:** session only (`app.requireAuth`)
- **Path params:** none
- **Query:** none
- **Body:** `{ firstPageDashboard?: { dashboardId: uuid } | null }`
- **Response:** `200` `{ id, email, name, avatarUrl, preferences }`
- **Notes:** Merged into the existing `users.preferences` object, so an unknown key is preserved rather than dropped. `firstPageDashboard` NAMES a dashboard rather than describing one — the panels and layout live in the dashboards module — and `null` means the built-in workspace overview, which is what every account gets until it is set. The id is deliberately **not** resolved here: a dashboard that was deleted, or that a grant later stopped this user from opening, 404s when the first page asks for it and the overview is shown instead, so this route needs no knowledge of grants.

#### `GET /api/v1/auth/oidc/:provider/start`
Begin an OIDC/OAuth2 login by redirecting to the provider's authorization URL.
- **Auth:** public/none
- **Path params:** `provider` — string, one of `google` (OIDC) or `github` (OAuth2)
- **Query:** none
- **Body:** none
- **Response:** `302` redirect to the provider's auth URL (with `client_id`, `redirect_uri`, `response_type=code`, `scope`, `state`)
- **Notes:** Generates a random `state`, stored in Redis (`oidc:state:<state>`) with 600s TTL. `404` if the provider is unknown; `400 provider_not_configured` if the provider's client id/secret env vars are unset.

#### `GET /api/v1/auth/oidc/:provider/callback`
Complete the OIDC/OAuth2 flow: exchange the code, upsert the user, start a session.
- **Auth:** public/none
- **Path params:** `provider` — string (`google` | `github`)
- **Query:** `code` — string (authorization code, required), `state` — string (CSRF state, required)
- **Body:** none
- **Response:** `302` redirect to `config.PUBLIC_URL`
- **Notes:** Validates `state` against the stored Redis value (single-use, via `getdel`). Exchanges the code for an access token, fetches the provider profile, then links by existing OAuth account → verified email → otherwise creates a new user (and a personal owner workspace). Sets `ibrahim_sid` session cookie. `400 oidc_invalid` if code/state missing; `401` on invalid state or failed token/userinfo exchange.

### Workspaces

Membership on workspace routes is checked against the workspace id in the path (not the `X-Workspace-Id` header). Non-members receive `404` (workspace existence is never leaked). Bearer tokens are rejected with `404` unless the token's workspace matches the path id.

#### `GET /api/v1/workspaces`
List the workspaces the caller belongs to.
- **Auth:** session only (`app.requireAuth`; bearer token also accepted)
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `200` `{ items: [{ id, name, slug, role }] }`

#### `POST /api/v1/workspaces`
Create a new workspace with the caller as owner.
- **Auth:** session only (`app.requireAuth`)
- **Path params:** none
- **Query:** none
- **Body:** `name` — string (1–120 chars)
- **Response:** `201` `{ id, name, slug, role: 'owner' }`
- **Notes:** Slug is derived from the name and de-duplicated. Writes `workspace.create` audit event.

#### `DELETE /api/v1/workspaces/:id`
Delete a workspace.
- **Auth:** owner (membership on the path workspace, min role `owner`)
- **Path params:** `id` — string, workspace id
- **Query:** none
- **Body:** none
- **Response:** `204` no content
- **Notes:** Writes `workspace.delete` audit event. `404` for non-members; `403` for non-owner members.

#### `GET /api/v1/workspaces/:id/members`
List the members of a workspace.
- **Auth:** viewer (membership min role `viewer`)
- **Path params:** `id` — string, workspace id
- **Query:** none
- **Body:** none
- **Response:** `200` `{ items: [{ userId, email, name, role, createdAt }] }`
- **Notes:** `404` for non-members.

#### `POST /api/v1/workspaces/:id/members`
Add an existing user to a workspace by email.
- **Auth:** admin (membership min role `admin`)
- **Path params:** `id` — string, workspace id
- **Query:** none
- **Body:** `email` — string (email), `role` — enum `owner` | `admin` | `editor` | `viewer`
- **Response:** `201` `{ userId, role }`
- **Notes:** Granting the `owner` role requires the actor to be an owner (`403` otherwise). `404 user` if no user with that email exists; `409 already_member` if already a member. Writes `member.add` audit event.

#### `PATCH /api/v1/workspaces/:id/members/:userId`
Change a member's role.
- **Auth:** admin (membership min role `admin`)
- **Path params:** `id` — string, workspace id; `userId` — string, target user id
- **Query:** none
- **Body:** `role` — enum `owner` | `admin` | `editor` | `viewer`
- **Response:** `200` `{ userId, role }`
- **Notes:** Any change to or from the `owner` role requires the actor to be an owner (`403`). Demoting the last remaining owner is rejected with `409 last_owner`. `404 member` if the target is not a member. Writes `member.role_change` audit event (with `from`/`to`).

#### `DELETE /api/v1/workspaces/:id/members/:userId`
Remove a member, or leave the workspace yourself.
- **Auth:** viewer if removing yourself (self-leave); otherwise admin
- **Path params:** `id` — string, workspace id; `userId` — string, target user id
- **Query:** none
- **Body:** none
- **Response:** `204` no content
- **Notes:** Removing another owner requires the actor to be an owner (`403`). The last remaining owner cannot leave or be removed (`409 last_owner`). `404 member` if the target is not a member. Writes `member.remove` audit event (with `role`, `selfLeave`).

### API Tokens

All token-management routes are credential-class: they require role `admin` (via `app.requireRole('admin')`, resolved against `X-Workspace-Id`) **and** session authentication — a bearer API token cannot manage tokens (`403` if `req.auth.kind !== 'session'`).

#### `GET /api/v1/api-tokens`
List active (non-revoked) API tokens for the current workspace.
- **Auth:** admin + session only
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `200` `{ items: [{ id, name, scopes, lastUsedAt, expiresAt, revokedAt, createdAt }] }`
- **Notes:** Never returns token plaintext or hashes. Scoped to the header-selected workspace.

#### `POST /api/v1/api-tokens`
Create a new API token and return its plaintext exactly once.
- **Auth:** admin + session only
- **Path params:** none
- **Query:** none
- **Body:** `name` — string (1–120 chars), `scopes` — non-empty array of enum (`read:*`, `write:workflows`, `run:workflows`, `write:connectors`, `read:alerts`, `write:alerts`, `run:pipelines`, `deploy:*`, `predict:models`, `invoke:apis`, `write:state-machines`, `write:infra`), `expiresAt` — ISO 8601 datetime string (optional)
- **Response:** `201` `{ id, name, scopes, lastUsedAt, expiresAt, revokedAt, createdAt, token }`
- **Notes:** `token` (prefix `ibr_`) is the plaintext, shown only in this response; only its SHA-256 hash is stored. Accepts `Idempotency-Key` header. Writes `token.create` audit event (with `name`, `scopes`).

#### `DELETE /api/v1/api-tokens/:id`
Revoke an API token.
- **Auth:** admin + session only
- **Path params:** `id` — string, token id
- **Query:** none
- **Body:** none
- **Response:** `204` no content
- **Notes:** Soft-revoke (sets `revokedAt`); scoped to the current workspace and only affects not-already-revoked tokens. `404` if no matching active token. Accepts `Idempotency-Key` header. Writes `token.revoke` audit event.

### Secrets

#### `POST /api/v1/secrets/:id/reveal`
Reveal the plaintext value of a stored secret.
- **Auth:** admin + session only (credential-class; bearer tokens rejected with `403`)
- **Path params:** `id` — string, secret id
- **Query:** none
- **Body:** none
- **Response:** `200` `{ id, ownerType, ownerId, key, value }`
- **Notes:** Scoped to the current (`X-Workspace-Id`) workspace. Fetches plaintext from the vault by the secret's owner/key. `404 secret` if the secret is not found in the workspace or the vault returns no value. Writes `secret.reveal` audit event (resourceType = the secret's owner type; metadata includes `secretId`, `key`). Accepts `Idempotency-Key` header.


---

### Data Sources

Connector CRUD, connection testing, and schema introspection. All paths mounted under `/api/v1`. Workspace-scoped (`X-Workspace-Id` required). Mutating requests accept `Idempotency-Key`.

Guards: `read` = `requireRole('viewer')` + `requireScope('read:connectors')`; `write` = `requireRole('editor')` + `requireScope('write:connectors')`.

Shared shapes:
- **Secrets (write):** `Record<string, string | null>` — PATCH semantics: absent key = keep, `null` = clear, string = replace. Keys validated against the connector type's declared `secretKeys`; unknown keys → 400 `unknown_secret_keys`.
- **Config:** `Record<string, unknown>`, re-validated against the per-type spec in the connector registry (each type has a strict zod object; e.g. `elasticsearch` requires `url`, `postgresql`/`mysql` require `host`/`database`/`username`, etc.). Values normalize to strings.
- **`google_drive` (PLAN_12 D0.3):** category `data`, config `{ clientEmail, projectId, folderId }`, secret `serviceAccountJson` (the whole JSON key file Google issues). Auth is a service account, not OAuth — a token can be minted on a schedule with nobody there to consent, and access is granted by SHARING a file or folder with `clientEmail`, which is why that address is config rather than a secret. `POST /data-sources/:id/test` mints a token and lists one file, and reports "authenticated, but no file is shared with it yet" rather than a bare `ok` when the account can see nothing. Scopes requested: `drive.readonly` + `spreadsheets.readonly`.
- **Source object (response):** `{ id, workspaceId, slug, name, type, category, status, statusMessage, lastCheckedAt, config, secrets, createdBy, createdAt, updatedAt }`. `secrets` is masked as `{ [key]: { set: boolean, secretId? } }` — plaintext never serialized.

#### `GET /api/v1/data-sources`
List data sources in the workspace (cursor-paginated).
- **Auth:** viewer + `read:connectors`
- **Path params:** none
- **Query:** `type` (string, optional), `status` (`connected` | `error` | `unknown`, optional), `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: Source[], nextCursor: string | null }`

#### `POST /api/v1/data-sources`
Create a new data source.
- **Auth:** editor + `write:connectors`
- **Path params:** none
- **Query:** none
- **Body:** `slug` (string, 1–64, `^[a-z0-9][a-z0-9-]*$`), `name` (string, 1–120), `type` (enum of registered connector types), `config` (record, default `{}`), `secrets` (record of string|null, default `{}`)
- **Response:** 201, serialized Source
- **Notes:** `category` is derived from the registry (never client-supplied). Writes secret values to the vault (`applySecretWrites`). Writes audit `connector.create`. Best-effort schedules recurring health checks (`upsertHealthSchedule`). Duplicate slug → 409 `slug_taken`.

#### `GET /api/v1/data-sources/:id`
Fetch a single data source.
- **Auth:** viewer + `read:connectors`
- **Path params:** `id` (data source id)
- **Query:** none
- **Body:** none
- **Response:** serialized Source (404 if not in workspace)

#### `PATCH /api/v1/data-sources/:id`
Partially update a data source.
- **Auth:** editor + `write:connectors`
- **Path params:** `id`
- **Query:** none
- **Body:** all optional — `slug` (string, 1–64, slug regex), `name` (string, 1–120), `config` (record), `secrets` (record of string|null). `type` is rejected.
- **Response:** serialized Source
- **Notes:** `type` present in body → 400 `type_immutable`. `config` is merged with existing then re-validated. If config or any secret changes, `status` → `unknown`, `statusMessage` cleared, and the connection pool is invalidated (`invalidatePool`). Secret writes go to the vault. Writes audit `connector.update`. Duplicate slug → 409 `slug_taken`.

#### `DELETE /api/v1/data-sources/:id`
Delete a data source.
- **Auth:** editor + `write:connectors`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** 204 (no content)
- **Notes:** Refuses with 409 `source_in_use` (includes `dependents`) if referenced by other resources. Removes all vault secrets (`vault.removeAll`), invalidates the pool, removes the health schedule, writes audit `connector.delete`.

#### `POST /api/v1/data-sources/:id/test`
Test the connection of an existing (persisted) source.
- **Auth:** editor + `write:connectors`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** ping result `{ ok, message, ... }`
- **Notes:** Loads secrets from the vault and pings the connector. Persists fresh health: updates `status` (`connected`/`error`), `statusMessage`, and `lastCheckedAt`.

#### `POST /api/v1/data-sources/test`
Pre-save connection test — nothing persisted.
- **Auth:** editor + `write:connectors`
- **Path params:** none
- **Query:** none
- **Body:** `type` (enum of connector types), `config` (record, default `{}`), `secrets` (record of string, default `{}`)
- **Response:** ping result
- **Notes:** Validates secret keys and config against the type spec, then pings. No DB or vault writes.

#### `GET /api/v1/data-sources/:id/status`
Return current health status.
- **Auth:** viewer + `read:connectors`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ status, statusMessage, lastCheckedAt }`

#### `GET /api/v1/data-sources/:id/es/indices`
List Elasticsearch indices for the source.
- **Auth:** viewer + `read:connectors`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ items: string[] }`
- **Notes:** Requires `type === 'elasticsearch'` (else 400 `wrong_source_type`). Loads vault secrets and connects live; connect failure → 502 `connector_unreachable`.

#### `GET /api/v1/data-sources/:id/sql/schemas`
List SQL schemas for a Postgres/MySQL source.
- **Auth:** viewer + `read:connectors`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ items: [...] }`
- **Notes:** Requires `type` of `postgresql` or `mysql` (else 400 `wrong_source_type`). Live connection; failure → 502 `connector_unreachable`.

#### `GET /api/v1/data-sources/:id/sql/tables/:schema/:table`
Describe columns of a SQL table.
- **Auth:** viewer + `read:connectors`
- **Path params:** `id`, `schema`, `table`
- **Query:** none
- **Body:** none
- **Response:** table description
- **Notes:** Requires `postgresql` or `mysql` (else 400 `wrong_source_type`). Live connection; failure → 502 `connector_unreachable`.

#### `GET /api/v1/data-sources/:id/mongo/collections`
List MongoDB collections for the source.
- **Auth:** viewer + `read:connectors`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ items: [...] }`
- **Notes:** Requires `type === 'mongodb'` (else 400 `wrong_source_type`). Live connection; failure → 502 `connector_unreachable`.

### Query Proxy

Server-side query proxy — the browser never talks to a data source directly. All paths under `/api/v1`. Workspace-scoped. Mutating requests accept `Idempotency-Key`.

Guards: `read` = `requireRole('viewer')` + `requireScope('read:query')`; `write` = `requireRole('editor')` + `requireScope('write:query')`. Every route takes a `:sourceId` path param.

#### `POST /api/v1/query/es/:sourceId/search`
Run an Elasticsearch search.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `index` (string, min 1), `query` (unknown, optional), `from` (int ≥0, optional), `size` (int 0–10000, optional), `sort` (unknown, optional), `timeRange` (optional `{ field (string), from? (string), to? (string) }`)
- **Response:** ES search result (proxied)

#### `POST /api/v1/query/es/:sourceId/console`
Raw ES console passthrough.
- **Auth:** editor + `write:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `method` (`GET` | `POST` | `PUT` | `DELETE`), `path` (string, min 1), `body` (record, optional)
- **Response:** raw ES response (proxied)
- **Notes:** If `consoleRequiresAdmin(method, path)` deems the call privileged, requires `memberRole` of `admin` or `owner` (else 403) and writes audit `query.es_console_admin`.

#### `GET /api/v1/query/es/:sourceId/indices`
List ES indices.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** none
- **Response:** `{ items: [...] }`

#### `GET /api/v1/query/es/:sourceId/health`
ES cluster health.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** none
- **Response:** health object (proxied)

#### `GET /api/v1/query/es/:sourceId/index-meta`
Index metadata for the dashboard cards.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** `index` (string, default `*`)
- **Body:** none
- **Response:** `{ shards, refreshInterval, fieldCount, lifecyclePolicy }`. `shards` (number | null) and `refreshInterval` (string, defaults `"1s"` — ES omits it when default) come from `indices.getSettings`; `fieldCount` (number) counts non-`_` mapped fields via `fieldCaps`; `lifecyclePolicy` (string | null) is `index.lifecycle.name`, null when no ILM policy is attached.
- **Notes:** For a wildcard/pattern `index`, `shards`/`refreshInterval`/`lifecyclePolicy` reflect the first matching index; `fieldCount` spans all matches.

#### `GET /api/v1/query/es/:sourceId/search-stats`
Cluster-wide average search latency for the dashboard latency card.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** none
- **Response:** `{ queryTotal, queryTimeMs, avgQueryLatencyMs, fetchTotal, fetchTimeMs, avgFetchLatencyMs }`. Summed across nodes from `nodes.stats` (`indices.search`); `avgQueryLatencyMs = queryTimeMs / queryTotal` (0 when no searches), rounded to 0.1 ms. Same for fetch.
- **Notes:** Counters are cumulative since node start — this is a lifetime average, not a windowed rate. Not per-index (node stats aggregate all indices).

#### `POST /api/v1/query/es/:sourceId/histogram`
Date-histogram aggregation over ES.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `index` (string, min 1), `query` (unknown, optional), `interval` (string, min 1), `timeRange` (required `{ field (string), from? (string), to? (string) }`)
- **Response:** `{ items: [...] }`

#### `GET /api/v1/query/es/:sourceId/index-settings`
Every editable setting for an index (or each index behind a pattern), read flat with defaults merged in.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** `index` (string, default `*`)
- **Body:** none
- **Response:** `{ items: [{ index, isDataStreamBacking, aliases, createdAt, uuid, numberOfShards, numberOfReplicas, autoExpandReplicas, refreshInterval, lifecycleName, lifecycleRolloverAlias, maxResultWindow, totalFieldsLimit, totalShardsPerNode, translogDurability, translogSyncInterval, defaultPipeline, priority, delayedTimeout, searchSlowlogQueryWarn, indexingSlowlogWarn, blocksRead, blocksWrite, blocksReadOnly, blocksMetadata }] }`
- **Notes:** `numberOfShards` is static — only `_split`/`_shrink`/reindex change it. Explicit settings win over cluster defaults. `isDataStreamBacking` flags `.ds-` indices, whose per-index edits are dropped at the next rollover.

#### `PUT /api/v1/query/es/:sourceId/index-settings`
Apply dynamic index settings.
- **Auth:** editor + `write:query`; audit-logged as `query.es_index_settings`
- **Path params:** `sourceId`
- **Body:** `index` (string, min 1), `settings` (strict object — any subset of `numberOfReplicas` (int 0–100), `autoExpandReplicas` (`"false"` | `"0-1"` | `"0-all"` | null), `refreshInterval` (ES duration or `-1`), `lifecycleName` (string | null), `lifecycleRolloverAlias` (string | null), `maxResultWindow` (int), `totalFieldsLimit` (int), `totalShardsPerNode` (int | null → -1), `translogDurability` (`request` | `async`), `translogSyncInterval` (duration), `defaultPipeline` (string | null), `priority` (int | null), `delayedTimeout` (duration), `searchSlowlogQueryWarn` (duration | null), `indexingSlowlogWarn` (duration | null), `blocksRead`, `blocksWrite`, `blocksReadOnly`, `blocksMetadata` (booleans))
- **Response:** `{ acknowledged, applied }` where `applied` is the flat ES settings body that was written
- **Notes:** The allowlist is the security boundary — static settings are unrepresentable. Empty patch → 400 `empty_update`; malformed durations → 400 `invalid_setting`.

#### `GET /api/v1/query/es/:sourceId/ilm-policies`
ILM policies available for the lifecycle dropdown.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Response:** `{ items: [{ name, phases, modifiedAt }] }`
- **Notes:** Returns `[]` (not an error) on clusters without ILM — OpenSearch, serverless.

#### `POST /api/v1/query/es/:sourceId/index-action`
Run an index-level operation.
- **Auth:** editor + `write:query`; `forcemerge`, `open`, `close`, `rollover`, `split`, `shrink` additionally require admin/owner. Audit-logged as `query.es_index_action`
- **Path params:** `sourceId`
- **Body:** `action` (`refresh` | `flush` | `clear_cache` | `forcemerge` | `open` | `close` | `rollover` | `split` | `shrink`), `index` (string), `maxNumSegments` (int, forcemerge), `onlyExpungeDeletes` (bool, forcemerge), `alias` (string, rollover), `target` (string) + `shards` (int) for split/shrink
- **Response:** `{ action, result }` (result proxied from ES)
- **Notes:** `open`/`close`/`rollover`/`split`/`shrink` refuse wildcard or comma index names. Split/shrink require the source index to be write-blocked; ES's own 400 is passed through unchanged.

#### `POST /api/v1/query/sql/:sourceId/execute`
Execute a read SQL query.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `query` (string, min 1), `params` (array, default `[]`), `maxRows` (int 1–MAX_ROWS_CAP, optional), `timeoutMs` (int 1–TIMEOUT_CAP_MS, optional)
- **Response:** query result set (proxied)

#### `POST /api/v1/query/sql/:sourceId/mutate`
Execute batched SQL mutations.
- **Auth:** editor + `write:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `statements` (array, 1–50) of `{ type: 'insert' | 'update' | 'delete', schema (string 1–128), table (string 1–128), values? (record), where? (record) }`. Statement type is a closed enum — DDL is unrepresentable.
- **Response:** `{ applied, ... }`
- **Notes:** Writes audit `query.sql_mutate` with per-statement `{ type, schema, table }` and the applied count.

#### `POST /api/v1/query/mongo/:sourceId/find`
Mongo find query.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `collection` (string, min 1), `filter` (record, default `{}`), `projection` (record, optional), `sort` (record, optional), `limit` (int 1–MAX_ROWS_CAP, optional), `skip` (int ≥0, optional)
- **Response:** documents (proxied)

#### `POST /api/v1/query/mongo/:sourceId/aggregate`
Mongo aggregation pipeline.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `collection` (string, min 1), `pipeline` (array of records, min 1)
- **Response:** aggregation result (proxied)

#### `POST /api/v1/query/mongo/:sourceId/update`
Single-document update (Compass-style inline edit).
- **Auth:** editor + `write:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `collection` (string, min 1), `filter` (record — typically `{ _id }`), `set` (record, optional), `unset` (array of string paths, optional). At least one of `set`/`unset` required.
- **Response:** `{ matched, modified, elapsedMs }`
- **Notes:** Requires `type === 'mongodb'`. Server builds `$set`/`$unset` — raw update operators are never accepted. `set` field names may not start with `$` (400 `invalid_field`) or be `_id` (400 `immutable_id`). A 24-hex-char `_id` is coerced to `ObjectId`. Runs `updateOne` (single doc). Writes audit `query.mongo_update` with `{ collection, matched, modified }`.

#### `POST /api/v1/query/http/:sourceId/request`
Proxy an HTTP request through a configured HTTP/bearer source.
- **Auth:** viewer + `read:query`
- **Path params:** `sourceId`
- **Query:** none
- **Body:** `method` (string, optional), `path` (string, optional), `headers` (record of string, optional), `query` (record of string, optional), `body` (unknown, optional)
- **Response:** upstream response (proxied)

#### `GET /api/v1/egress-allowlist`
List the hosts this workspace has opted back in for server-side fetches (§22.4).
- **Auth:** viewer + `read:query`
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ items: [{ id, host, createdBy, createdAt }] }`, newest first.
- **Notes:** Readable at viewer level so a screen can say *why* a private target is refused, and whether it already is not.

#### `POST /api/v1/egress-allowlist`
Allow one private host for server-side fetches.
- **Auth:** **admin** + `write:query`
- **Path params:** none
- **Query:** none
- **Body:** `host` (str 1..255, lower-cased — a hostname, an IP literal, or an IPv4 CIDR block)
- **Response:** `201` `{ id, host, createdBy, createdAt }`; `200` with the existing row when the host is already allowed (same end state, not a conflict).
- **Notes:** This is the only lever that opens the §22.4 SSRF guard, and it applies to every server-side fetch the workspace makes — the API builder's send (saved and ad-hoc), webhook actions, `http-test` steps, sensors. Admin-gated because an entry lets any member have the SERVER fetch that host. Refused with `400 host_refused` no matter who asks: link-local (`169.254.0.0/16`, the cloud-metadata credential endpoint), the metadata hostnames (`metadata.google.internal`, `metadata.goog`, `instance-data`), any CIDR block containing link-local, and a prefix shorter than `/8` (which would switch the guard off rather than open a host). `400 invalid_host` for anything that is not a hostname, IP or IPv4 CIDR. Writes an `egress.allow` audit event. It does not make a host *reachable*: the server's own `localhost` is its machine, not the caller's.

#### `DELETE /api/v1/egress-allowlist/:id`
Refuse that host again.
- **Auth:** **admin** + `write:query`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204`
- **Notes:** `404 egress allowlist entry` when it is not in this workspace. Writes an `egress.revoke` audit event.

### Saved Searches

Saved-search CRUD for Elasticsearch sources. All paths under `/api/v1`. Workspace-scoped. Mutating requests accept `Idempotency-Key`.

Guards: `read` = `requireRole('viewer')` + `requireScope('read:searches')`; `write` = `requireRole('editor')` + `requireScope('write:searches')`.

Saved-search object (response): `{ id, workspaceId, name, sourceId, indexPattern, queryLanguage, queryText, filters, columns, timeField, timeRange, createdBy, createdAt, updatedAt }`.

Shared body shapes:
- **filter:** `{ field (string min 1), value (string | number | boolean), negate? (boolean) }`
- **timeRange:** discriminated union on `type` — `{ type: 'relative', value: '15m' | '1h' | '6h' | '24h' | '7d' }` OR `{ type: 'absolute', from (string min 1), to (string min 1) }`

#### `GET /api/v1/saved-searches`
List saved searches (cursor-paginated).
- **Auth:** viewer + `read:searches`
- **Path params:** none
- **Query:** `sourceId` (uuid, optional), `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: SavedSearch[], nextCursor: string | null }`

#### `POST /api/v1/saved-searches`
Create a saved search.
- **Auth:** editor + `write:searches`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–120), `sourceId` (uuid), `indexPattern` (string 1–512), `queryLanguage` (`kql` | `lucene` | `dsl`), `queryText` (string, default `''`), `filters` (array of filter, default `[]`), `columns` (array of string, default `[]`), `timeField` (string, default `@timestamp`), `timeRange` (required, see shape above)
- **Response:** 201, serialized SavedSearch
- **Notes:** `sourceId` must resolve to an `elasticsearch` source (else 400 `wrong_source_type`). For `dsl` language the `queryText` must be a valid JSON object (validated up front); `kql`/`lucene` are validated lazily at execute time.

#### `GET /api/v1/saved-searches/:id`
Fetch a saved search.
- **Auth:** viewer + `read:searches`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized SavedSearch (404 if not in workspace)

#### `PATCH /api/v1/saved-searches/:id`
Partially update a saved search.
- **Auth:** editor + `write:searches`
- **Path params:** `id`
- **Query:** none
- **Body:** all fields from create, all optional (partial)
- **Response:** serialized SavedSearch
- **Notes:** If `sourceId` changes, the new source must be `elasticsearch` (else 400 `wrong_source_type`). Validates the effective `queryLanguage`/`queryText` pair (patched value or existing). Empty body returns the existing record unchanged.

#### `DELETE /api/v1/saved-searches/:id`
Delete a saved search.
- **Auth:** editor + `write:searches`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** 204 (no content)


---

### Datasets

#### `GET /api/v1/datasets`
List datasets in the workspace (cursor-paginated).
- **Auth:** Viewer + `read:datasets`
- **Path params:** none
- **Query:** `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string, opaque)
- **Body:** none
- **Response:** `{ items: Dataset[], nextCursor }`. Each `Dataset`: `id, workspaceId, label, sourceId, query, source, fields, cache, refreshedAt, createdBy, createdAt, updatedAt`.
- **Notes:** `source` (PLAN_12 D0.2) is the shape a dataset's rows come from and is always present, including on rows written before the column existed:
  `{ kind: 'connection', sourceId, query }` · `{ kind: 'file', uploadRef, filename, format, sheet?, delimiter? }` · `{ kind: 'object_storage', provider: 's3'|'r2'|'minio', uri, format, sheet?, delimiter? }` · `{ kind: 'google_drive', connectorId, fileId, fileName, mimeType?, format?, sheet?, range?, delimiter? }` (PLAN_12 D0.3), with `format` one of `csv`|`excel`|`parquet`. For a non-connection source, `sourceId` is `null` and `query` holds the file name or URI. On a `google_drive` source `format` is optional and its ABSENCE means a native Google Sheet, read through the Sheets API rather than downloaded; `fileId` must match `^[A-Za-z0-9_-]+$`, so a URL is refused.

#### `POST /api/v1/datasets`
Create a dataset bound to a tabular source.
- **Auth:** Editor + `write:datasets`
- **Path params:** none
- **Query:** none
- **Body:** `label` (string 1–255), `source` (source object, see `GET /datasets`) **or** the legacy pair `sourceId` (uuid) + `query` (string 1–20000), `fields` (array ≤500 of `{ key, label, kind: 'dimension'|'metric' }`, default `[]`), `cache` (`{ ttlSeconds: int 1–86400 }` | null, default null)
- **Response:** `201` with serialized `Dataset`.
- **Notes:** A body with neither `source` nor a `sourceId`+`query` pair is `400`. A `connection` source's `sourceId` must resolve to an in-workspace source of a tabular type, else `400 wrong_source_type`; a `file` source's `uploadRef` must be an upload in THIS workspace, else `404`; an `object_storage` `uri` is parsed at save time (`400 invalid_object_uri`); a `google_drive` source's `connectorId` must be an in-workspace data source of type `google_drive`, else `404` / `400 wrong_source_type`. Accepts `Idempotency-Key`.

#### `POST /api/v1/datasets/preview`
Run a query live (no persistence, no cache, hard row cap) for the builder.
- **Auth:** Viewer + `read:datasets`
- **Path params:** none
- **Query:** none
- **Body:** `source` (source object) **or** `sourceId` (uuid) + `query` (string 1–20000); `variables` (record of name→value, ≤32 keys, default `{}`)
- **Response:** query result `{ fields, rows, ... }` plus `fromCache: false`.
- **Notes:** Validates the source the same way `POST /datasets` does. Capped at `PREVIEW_MAX_ROWS`. A file or object-storage preview reads and parses the file, so `fields` is derived from the file's own header — which is how a dataset learns its columns without anybody typing one.

#### `POST /api/v1/datasets/uploads`
Upload a CSV / Excel / Parquet file for a dataset to read (PLAN_12 D0.2).
- **Auth:** Editor + `write:datasets`
- **Path params:** none
- **Query:** none
- **Body:** `multipart/form-data` with one `file` part
- **Response:** `201` `{ uploadRef, filename, sizeBytes, format, fields, rows, rowCount, sheets? }` — `rows` capped at `PREVIEW_MAX_ROWS`, `sheets` present for a workbook.
- **Notes:** The format is taken from the extension (`.csv`/`.tsv`/`.txt`, `.xlsx`/`.xlsm`, `.parquet`), else `400 unsupported_file_type`. The file is PARSED BEFORE it is stored, so an unreadable file (`400 invalid_xlsx`, `invalid_csv`, `invalid_parquet`, `encrypted_xlsx`, `legacy_xls`) or one past `DATASET_FILE_MAX_ROWS` (`400 dataset_too_large`) fails at the upload rather than at the first chart built on it. Size cap `DATASET_UPLOAD_MAX_BYTES` (`400 file_too_large`). The upload is not a dataset until a `POST /datasets` names its `uploadRef`; refs are workspace-scoped.

#### `GET /api/v1/datasets/google-drive/files`
List the spreadsheets and tabular files one Google Drive connector can see (PLAN_12 D0.3).
- **Auth:** Viewer + `read:datasets`
- **Path params:** none
- **Query:** `connectorId` (uuid, required), `search` (string ≤255, matches the file name), `folderId` (string ≤255), `pageToken` (string ≤4000), `limit` (int 1–200, default 50)
- **Body:** none
- **Response:** `{ items: DriveFile[], nextPageToken }`. Each `DriveFile`: `{ id, name, mimeType, sizeBytes, modifiedTime, isSheet }`.
- **Notes:** A dataset stores a Drive file ID and nobody knows one, so this is the picker behind it. The listing is the SERVICE ACCOUNT's own view of Drive — only what has been shared with its `client_email` — so an empty list means nothing has been shared, not that the connector is broken. Native Google Sheets, CSV/TSV, Excel and Parquet only. The connector is loaded workspace-scoped before a token is minted (`404` across a workspace boundary), and Google's `403`/`404` both map to `404 google_not_shared`, whose message names the fix.

#### `GET /api/v1/datasets/google-drive/sheets`
The tab names of one Google Sheet.
- **Auth:** Viewer + `read:datasets`
- **Path params:** none
- **Query:** `connectorId` (uuid, required), `fileId` (string ≤255, required)
- **Body:** none
- **Response:** `{ items: string[] }`
- **Notes:** Lets the editor offer the tabs instead of asking somebody to type one. A `sheet` a dataset names that is not among these is `400 unknown_sheet` at read time, with the real tab names in the message.

#### `GET /api/v1/datasets/:id`
Fetch a single dataset.
- **Auth:** Viewer + `read:datasets`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized `Dataset`.

#### `PATCH /api/v1/datasets/:id`
Partially update a dataset.
- **Auth:** Editor + `write:datasets`
- **Path params:** `id`
- **Query:** none
- **Body:** partial of create — any of `label, source, sourceId, query, fields, cache`
- **Response:** serialized `Dataset` (unchanged existing row if body is empty).
- **Notes:** `source` replaces the source outright; a lone `sourceId` or `query` is merged with the stored connection, and is refused with `400 wrong_source_kind` on a file / object-storage / Drive dataset, where `query` is the file's name rather than a statement. Accepts `Idempotency-Key`.

#### `DELETE /api/v1/datasets/:id`
Delete a dataset.
- **Auth:** Editor + `write:datasets`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** Blocked with `409 dataset_in_use` (listing dependent visualizations) if any visualization references it. Accepts `Idempotency-Key`.

#### `POST /api/v1/datasets/:id/run`
Execute a stored dataset query (cache-aware).
- **Auth:** Viewer + `read:datasets`
- **Path params:** `id`
- **Query:** none
- **Body:** `variables` (record of name→value, ≤32 keys, default `{}`)
- **Response:** `{ fields, rows, elapsedMs, fromCache }`.
- **Notes (PLAN_12 D0.2):** A `file` / `object_storage` dataset reads and parses its file instead of running a query; `variables` interpolate a query and so do nothing there. Object-storage reads use the server's per-provider credentials (`DATASET_S3_*`, `DATASET_R2_*`, or `S3_*` for `minio`) and answer `503 object_storage_not_configured` when they are absent. `POST /analytics/query` works over these datasets too: the same planner and the same policies, aggregated in-process by the DuckDB broker (`analytics/duck.ts`, FEDERATED_QUERY Tier B) — joins and calculated fields included. `POST /datasets/:id/joins` no longer requires both datasets on one data source: a target on another connection, a file or an Elasticsearch index is read out side by side (`analytics/federate.ts`, the primary's own filters pushed down) and joined in the broker. Each side is capped at `DATASET_FILE_MAX_ROWS` (an Elasticsearch side at 10,000) and refused past it with `400 side_too_large`; an engine rejection is `400 broker_error`, a query past `ANALYTICS_DUCKDB_TIMEOUT_MS` is `400 broker_timeout`. Self-joins are still refused (`self_join`).

---

### Visualizations

#### `GET /api/v1/visualizations`
List visualizations in the workspace (cursor-paginated).
- **Auth:** Viewer + `read:visualizations`
- **Path params:** none
- **Query:** `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string)
- **Body:** none
- **Response:** `{ items: Visualization[], nextCursor }`. Each `Visualization`: `id, workspaceId, name, description, type, queryMode, datasetId, sourceId, customQuery, xKey, seriesKeys, compare, graph, createdBy, createdAt, updatedAt`.

#### `POST /api/v1/visualizations`
Create a visualization (chart config).
- **Auth:** Editor + `write:visualizations`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–255), `description` (string ≤2000, default `''`), `type` (enum: line, area, bar, stacked-bar, pie, donut, scatter, radar, radial, treemap, funnel, heatmap, graph), `queryMode` (`'dataset'|'custom'`), `datasetId` (uuid, optional), `sourceId` (uuid, optional), `customQuery` (string 1–20000, optional), `xKey` (string ≤255, default `''`), `seriesKeys` (array ≤50 of string 1–255, default `[]`), `compare` (`'overlay'|'side-by-side'|'normalized'`, default `overlay`), `graph` (`{ sourceKey, targetKey, labelKey?, valueKey? }` | null, default null)
- **Response:** `201` with serialized `Visualization`.
- **Notes:** Cross-field rule — `queryMode=dataset` requires `datasetId`; `queryMode=custom` requires `sourceId` + `customQuery`. Refs validated in-workspace; custom source must be tabular (`400 wrong_source_type`). Accepts `Idempotency-Key`.

#### `GET /api/v1/visualizations/:id`
Fetch a single visualization.
- **Auth:** Viewer + `read:visualizations`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized `Visualization`.

#### `PATCH /api/v1/visualizations/:id`
Partially update a visualization.
- **Auth:** Editor + `write:visualizations`
- **Path params:** `id`
- **Query:** none
- **Body:** partial of create — any of `name, description, type, queryMode, datasetId, sourceId, customQuery, xKey, seriesKeys, compare, graph`
- **Response:** serialized `Visualization` (unchanged existing row if body is empty).
- **Notes:** `queryMode` rule re-checked against the merged shape (`400 validation_error`); refs re-validated. Accepts `Idempotency-Key`.

#### `DELETE /api/v1/visualizations/:id`
Delete a visualization.
- **Auth:** Editor + `write:visualizations`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** Blocked with `409 visualization_in_use` (listing dependent dashboards) if any dashboard panel references it. Accepts `Idempotency-Key`.

#### `POST /api/v1/visualizations/:id/data`
Fetch rendered data for a visualization.
- **Auth:** Viewer + `read:visualizations`
- **Path params:** `id`
- **Query:** none
- **Body:** `variables` (record of name→value, ≤32 keys, default `{}`), `timeRange` (`{ field: string 1–255, from?: string, to?: string }`, optional)
- **Response:** `{ fields, rows }`.

---

### Dashboards

#### `GET /api/v1/dashboards`
List dashboards in the workspace (cursor-paginated), optionally filtered by tag.
- **Auth:** Viewer + `read:dashboards`
- **Path params:** none
- **Query:** `tag` (string ≤64, optional — matches tag array membership), `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string)
- **Body:** none
- **Response:** `{ items: Dashboard[], nextCursor }`. Each `Dashboard`: `id, workspaceId, name, description, tags, variables, panels, refreshInterval, timeRange, shared (bool: shareToken set), createdBy, createdAt, updatedAt`.

#### `POST /api/v1/dashboards`
Create a dashboard.
- **Auth:** Editor + `write:dashboards`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–255), `description` (string ≤2000, default `''`), `tags` (array ≤32 of string 1–64, default `[]`), `variables` (array ≤32 of VariableDef, default `[]`), `panels` (array ≤64 of Panel, default `[]`), `refreshInterval` (int 5–86400 | null, default null), `timeRange` (dashboard TimeRange, default `{ type: 'relative', value: '24h' }`)
  - **VariableDef:** `name` (string, `$`-prefixed alphanumeric, ≤64), `label` (string ≤255, default `''`), `source` (discriminated on `type`: `{ type: 'static', values: string[≤500] }` | `{ type: 'query', sourceId: uuid, query: string 1–20000 }`), `defaultValue` (variable value, optional)
  - **Panel:** `id` (string 1–64), `title` (string ≤255, default `''`), `vizId` (uuid, optional), `inline` (full viz config, optional), `layout` (`{ x: 0–1000, y: 0–10000, w: 1–1000, h: 1–1000 }` ints), `timeOverride` (dashboard TimeRange, optional). Exactly one of `vizId`/`inline` required.
  - **Dashboard TimeRange:** `{ type: 'relative', value: '15m'|'1h'|'6h'|'24h'|'7d' }` | `{ type: 'absolute', from: datetime, to: datetime }`
- **Response:** `201` with serialized `Dashboard`.
- **Notes:** Panel ids and variable names must each be unique. Every panel `vizId` must reference an existing in-workspace visualization. Accepts `Idempotency-Key`.

#### `GET /api/v1/dashboards/:id`
Fetch a single dashboard.
- **Auth:** Viewer + `read:dashboards`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized `Dashboard`.

#### `PATCH /api/v1/dashboards/:id`
Partially update a dashboard.
- **Auth:** Editor + `write:dashboards`
- **Path params:** `id`
- **Query:** none
- **Body:** partial of create — any of `name, description, tags, variables, panels, refreshInterval, timeRange` (same shapes/constraints as create)
- **Response:** serialized `Dashboard` (unchanged existing row if body is empty).
- **Notes:** Panel-id/variable-name uniqueness re-checked; if `panels` present, all `vizId` refs re-validated. Accepts `Idempotency-Key`.

#### `DELETE /api/v1/dashboards/:id`
Delete a dashboard.
- **Auth:** Editor + `write:dashboards`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** Accepts `Idempotency-Key`.

#### `POST /api/v1/dashboards/:id/panels/:panelId/data`
Fetch data for a single dashboard panel (UI fetches panels in parallel).
- **Auth:** Viewer + `read:dashboards`
- **Path params:** `id`, `panelId`
- **Query:** none
- **Body:** `variables` (record of name→value, ≤32 keys, default `{}`), `timeRange` (`{ field: string 1–255, from?: string, to?: string }`, optional)
- **Response:** `{ fields, rows }`.

#### `GET /api/v1/dashboards/:id/annotations`
List deployment/alert annotation events in a time range (alerts-only until plan 10).
- **Auth:** Viewer + `read:dashboards`
- **Path params:** `id`
- **Query:** `from` (ISO datetime w/ offset, required), `to` (ISO datetime w/ offset, required)
- **Body:** none
- **Response:** `{ items }`.

#### `POST /api/v1/dashboards/:id/share`
Create/rotate the public share link for a dashboard.
- **Auth:** Editor + `write:dashboards`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ url, token }` (url = `<PUBLIC_URL>/shared/dashboards/<token>`).
- **Notes:** Regenerating rotates the token, revoking any prior link. Accepts `Idempotency-Key`.

#### `POST /api/v1/dashboards/:id/export`
Export a dashboard to PNG (not yet implemented).
- **Auth:** Editor + `write:dashboards`
- **Path params:** `id`
- **Query:** none
- **Body:** `format` (literal `'png'`)
- **Response:** always `501 not_implemented` (planned for plan 17).
- **Notes:** Dashboard existence is still validated before the 501. Accepts `Idempotency-Key`.

---

### Shared Dashboards (public, mounted at root — no `/api/v1` prefix)

Public capability routes: the share token in the path is the capability. Read-only, rate-limited to 120 requests/minute. Variable query sources are stripped so shared links never leak source ids or query text.

#### `GET /shared/dashboards/:token`
Fetch a shared dashboard definition by token.
- **Auth:** public (rate-limited)
- **Path params:** `token`
- **Query:** none
- **Body:** none
- **Response:** `{ id, name, description, tags, variables, panels, refreshInterval, timeRange }`. Each variable reduced to `{ name, label, defaultValue, values }` — `values` populated only for `static` sources (empty array for query sources).

#### `POST /shared/dashboards/:token/panels/:panelId/data`
Fetch a single panel's data for a shared dashboard.
- **Auth:** public (rate-limited)
- **Path params:** `token`, `panelId`
- **Query:** none
- **Body:** `variables` (record of name→value, ≤32 keys, default `{}`), `timeRange` (`{ field: string 1–255, from?: string, to?: string }`, optional)
- **Response:** `{ fields, rows }`.
- **Notes:** Workspace scope is derived from the dashboard row; the token grants only this dashboard's panels.


---

### Observe

#### `GET /api/v1/services`
List monitored services in the workspace (cursor-paginated).
- **Auth:** viewer + `read:observe`
- **Path params:** none
- **Query:** `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: MonitoredService[], nextCursor: string|null }` — each item: `{ id, workspaceId, slug, name, env, team, scrape, slo, retentionDays, enabled, status, lastScrapeStatus, lastScrapeAt, lastScrapeError, createdBy, createdAt, updatedAt }`
- **Notes:** Ordered by `createdAt` desc then `id` desc; cursor decodes to `{ createdAt, id }`.

#### `POST /api/v1/services`
Create a monitored service and register its scrape schedule.
- **Auth:** editor + `write:observe`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–200), `env` (`production`|`staging`), `team` (string ≤200, nullable, optional), `scrape` (discriminated union on `type`), `slo` (`{ p95LatencyMs: number>0 ≤600000, errorRatePct: number 0–100, uptimePct: number 0–100 }`), `retentionDays` (int 1–3650, default 30), `enabled` (bool, default true).
  - `scrape` type `prometheus`: `{ type, url: url, intervalSeconds: int 5–3600 default 60, auth?, mapping: Record<metricKey,string> }` — pulls an OpenMetrics/Prometheus text exposition endpoint; `mapping` values are series `__name__`.
  - `scrape` type `promql`: `{ type, url: url, intervalSeconds: int 5–3600 default 60, auth?, mapping: Record<metricKey,string> }` — `url` is the base of a Prometheus-compatible query API (Prometheus, Thanos, Mimir, Cortex, VictoriaMetrics); `/api/v1/query` is appended and `mapping` values are PromQL expressions, evaluated once per tick.
  - `scrape` type `elasticsearch`: `{ type, sourceId: uuid, index: string 1–500, timeField: string 1–200 default '@timestamp', intervalSeconds: int 5–3600 default 60, mapping: Record<metricKey,string> }` — `mapping` values are numeric fields, averaged over the interval.
  - `auth` (HTTP drivers only): `{ type: 'none' }` | `{ type: 'bearer', token? }` | `{ type: 'basic', username, password? }`. `token`/`password` are **write-only** — they are moved into the vault under (`monitored_service`, serviceId) and never stored in the config or returned by any response. Omit them on `PATCH` to keep the stored value; switching scheme or driver clears material the new config cannot use.
  - `mapping` keys are metric keys `cpu|memory|requests|errors|latency|connections`; must map ≥1 metric.
- **Response:** `201` with serialized service (`scrape.auth` carries the scheme only).
- **Notes:** For `elasticsearch` scrape, `sourceId` is validated against an existing data source. Slug is auto-generated (unique) from `name`. Writes audit `monitored_service.create`.

#### `GET /api/v1/services/:id`
Fetch a single monitored service.
- **Auth:** viewer + `read:observe`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized service.
- **Notes:** 404 if not found in workspace.

#### `PATCH /api/v1/services/:id`
Partially update a monitored service and re-sync its scrape schedule.
- **Auth:** editor + `write:observe`
- **Path params:** `id`
- **Query:** none
- **Body:** all optional (partial): `name` (string 1–200), `env` (`production`|`staging`), `team` (string ≤200, nullable), `scrape` (same union as create), `slo`, `retentionDays` (int 1–3650), `enabled` (bool).
- **Response:** serialized (updated) service.
- **Notes:** For `elasticsearch` scrape, `sourceId` re-validated. Sending `scrape` without `auth.token`/`auth.password` keeps the vaulted secret; changing scheme or driver drops the material the new config cannot use. Renaming regenerates the slug. Re-syncs scrape schedule (interval/enabled/driver changes). Writes audit `monitored_service.update` with changed field names.

#### `DELETE /api/v1/services/:id`
Delete a monitored service and remove its scrape schedule.
- **Auth:** editor + `write:observe`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** Writes audit `monitored_service.delete`.

#### `GET /api/v1/services/:id/summary`
Return SLO/health summary for a service over a time window.
- **Auth:** viewer + `read:observe`
- **Path params:** `id`
- **Query:** `range` (`15m`|`1h`|`6h`|`24h`|`7d`, default `1h`)
- **Body:** none
- **Response:** `{ range, ...summary }` (computed summary metrics for the window).

#### `GET /api/v1/services/:id/metrics/:metric`
Return a downsampled timeseries for one normalized metric.
- **Auth:** viewer + `read:observe`
- **Path params:** `id`, `metric` (one of `cpu|memory|requests|errors|latency|connections`)
- **Query:** `range` (`15m`|`1h`|`6h`|`24h`|`7d`, default `1h`), `step` (int seconds 5–86400, optional — actual bucket may widen to bound point count)
- **Body:** none
- **Response:** `{ metric, range, step, points }`
- **Notes:** Unknown `:metric` → 400 `invalid_metric`.

#### `GET /api/v1/services/:id/events`
List status/scrape events for a service over a window.
- **Auth:** viewer + `read:observe`
- **Path params:** `id`
- **Query:** `range` (`15m`|`1h`|`6h`|`24h`|`7d`, default `24h`)
- **Body:** none
- **Response:** `{ range, items }`

### Overview

#### `GET /api/v1/overview`
Aggregated home-page dashboard snapshot for the workspace.
- **Auth:** viewer + `read:overview`
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** overview payload from `getOverview` (Redis-cached aggregate).
- **Notes:** Sends `Cache-Control: private, max-age=15` (matches Redis TTL); poll-friendly.

### Topology

#### `GET /api/v1/topology/graph`
Derived service-topology graph for the workspace.
- **Auth:** viewer + `read:dashboards`
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** graph payload from `getTopologyGraph` (Redis-backed).
- **Notes:** Read-only.

### Alerts

#### `GET /api/v1/alert-rules`
List alert rules (cursor-paginated, filterable).
- **Auth:** viewer + `read:alerts`
- **Path params:** none
- **Query:** `enabled` (`true`|`false`, optional), `severity` (`critical`|`warning`|`info`, optional), `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: AlertRule[], nextCursor }` — each rule: `{ id, workspaceId, name, description, severity, enabled, condition, channels, escalation, labels, autoResolve, state: { status, lastValue, lastEvaluatedAt, lastError, activeAlertId }, createdBy, createdAt, updatedAt }`
- **Notes:** Ordered by `createdAt` desc then `id` desc.

#### `POST /api/v1/alert-rules`
- **O4 condition fields:** `warning: { threshold }` — an earlier threshold on the same comparison; must be reached before `threshold` (below it for `>`/`>=`, above for `<`/`<=`), refused for `==`/`!=` and for `k8s` · `workflow` · `http` · `composite`. Crossing it sets the rule `warning` and sends one `warn` notification per excursion; it never creates an alert. `openIncident: true` opens a support case of type `incident` on fire, and appends later firings to it while it is open. `query: { kind: 'composite', ruleIds (2–20, unique), op: 'and' | 'or' }` runs no query — its value is how many members are firing — and requires `operator: '>='` with `threshold` = `ruleIds.length` (and) or `1` (or); `400 composite_cycle` for self-reference or a loop, `400 unknown_rule` for a member outside the workspace. Channels may now be `slack` · `teams` · `whatsapp` · `pagerduty` as well.
Create an alert rule and register its evaluation schedule.
- **Auth:** editor + `write:alerts`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–120), `description` (string ≤2000, default ''), `severity` (`critical`|`warning`|`info`), `enabled` (bool, default true), `condition`, `channels` (array of channel, ≤20, default []), `escalation` (escalation|null, default null), `labels` (Record<string,string≤255>, default {}), `autoResolve` (bool, default true).
  - `condition`: `{ sourceId: uuid, query, operator: one of >|>=|<|<=|==|!=, threshold: finite number, forDuration: duration string (e.g. '30s','5m','1h', default '0s'), evaluateEvery: duration string (≥1s) }`
  - `condition.query` discriminated on `kind`:
    - `es`: `{ kind, index: string 1–512, dsl: object (default {match_all:{}}), extract: 'count' | { agg: string 1–255 } (default 'count') }`
    - `sql`: `{ kind, text: string 1–20000, extract: 'scalar' (default) }`
    - `http`: `{ kind, path: string ≤2048 (default '/'), extract: { jsonPath: string 1–1024 } }`
    - `logs`: `{ kind, q?: string ≤4000, filters: telemetry filter[] ≤30 (default []), agg: 'count'|'distinct' (default 'count'), field?: string (required by `distinct`), window: duration (default '5m') }` — reads `ibrahim-logs`, **no `sourceId`**
    - `traces`: `{ kind, check: 'error-spans'|'error-rate'|'latency-p95'|'latency-p99'|'latency-avg'|'span-count'|'trace-count', q?, filters (≤30), service?, operation?, spanKind?: 'server'|'client'|'internal'|'producer'|'consumer', window: duration (default '15m') }` — reads `ibrahim-traces`, **no `sourceId`**
  - `channel`: `{ sourceId: uuid, template?: string ≤20000 }`
  - `escalation`: `{ afterMinutes: number >0 ≤1440, channels: channel[] 1–20 }`
- **Response:** `201` with serialized rule.
- **Notes:** Validates refs: condition source type must match query kind (`es`→elasticsearch, `sql`→postgresql/mysql, `http`→bearer); `metric`, `k8s`, `workflow`, `logs` and `traces` read stores the platform collected itself and carry no source at all (`OWN_STORE_QUERY_KINDS`); channel sources must be telegram/slack/email_smtp/bearer (`wrong_source_type` 400 otherwise). Writes audit `alert_rule.create`.

#### `GET /api/v1/alert-rules/:id`
Fetch a single alert rule.
- **Auth:** viewer + `read:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized rule.

#### `PATCH /api/v1/alert-rules/:id`
Partially update an alert rule and re-sync its schedule.
- **Auth:** editor + `write:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** all fields of create, partial: `name`, `description`, `severity`, `enabled`, `condition`, `channels`, `escalation`, `labels`, `autoResolve`.
- **Response:** serialized (updated) rule.
- **Notes:** Re-runs ref validation against merged condition/channels/escalation. Writes audit `alert_rule.update` with changed field names.

#### `DELETE /api/v1/alert-rules/:id`
- **O4:** `409 rule_in_use` while a composite rule lists this rule as a member — the message names the composites. Deleting also removes the rule's `warn` delivery rows and its transitions.
Delete an alert rule plus its alert instances and notification log.
- **Auth:** editor + `write:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** Cancels escalations, removes schedule, deletes child alerts and their notifications. Writes audit `alert_rule.delete`.

#### `POST /api/v1/alert-rules/:id/test`
Evaluate a rule's condition immediately without changing state or notifying.
- **Auth:** editor + `write:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ value, wouldFire }`
- **Notes:** No state change, no notifications.

#### `GET /api/v1/alert-rules/:id/transitions`
Every change of the rule's evaluation status (DATADOG_IMPLT_2 O4).
- **Auth:** read
- **Query:** `limit` 1–500 (default 100)
- **Response:** `200` `{ items: [{ id, from, to, value, threshold, alertId, at }] }`, newest first — statuses `ok · warning · pending · firing`
- **Notes:** append-only, written by the evaluator after the state write (best-effort). A 0s hold moves warning → pending → firing in one tick and records both. An eval error records nothing. A manual resolve records `firing → ok` with `value: null`. The rule's `state` also gained `incidentCaseId`.

#### Alert notifications — O4 delivery
- `slack` · `teams` · `whatsapp` deliver through the connector's sender (they used to fail with a plan-17 stub error).
- `pagerduty` sends Events API v2 (`PAGERDUTY_EVENTS_URL`) with `dedup_key` = the alert id: `trigger` on fire and escalate, `resolve` on resolve. A `warn` is not paged — it is recorded as `alert.notification.skipped`, not as a delivery.
- `warn` rows in `alert_notifications` have `alertId: null` and `ruleId` set; a `bearer` webhook receives `alertId: null, kind: 'warn', status: 'warning'`.

#### `GET /api/v1/alerts`
List alert instances (cursor-paginated, filterable).
- **Auth:** viewer + `read:alerts`
- **Path params:** none
- **Query:** `status` (`active`|`acknowledged`|`resolved`, optional), `severity` (`critical`|`warning`|`info`, optional), `ruleId` (uuid, optional), `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: Alert[], nextCursor }` — each alert: `{ id, ruleId, workspaceId, status, severity, value, threshold, triggeredAt, acknowledgedAt, acknowledgedBy, resolvedAt, resolutionNote, silencedUntil, createdAt }`
- **Notes:** Ordered by `createdAt` desc then `id` desc.

#### `GET /api/v1/alerts/:id`
Fetch a single alert instance.
- **Auth:** viewer + `read:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized alert.

#### `POST /api/v1/alerts/:id/acknowledge`
Acknowledge an active alert and cancel its escalation timer.
- **Auth:** editor + `write:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized alert.
- **Notes:** Only valid when status is `active`; otherwise `409 invalid_transition`. Publishes `acknowledged` event, writes audit `alert.acknowledge`.

#### `POST /api/v1/alerts/:id/resolve`
Resolve an alert, optionally with a note.
- **Auth:** editor + `write:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** `note` (string ≤2000, optional) — body defaults to `{}`.
- **Response:** serialized (resolved) alert.
- **Notes:** `409 invalid_transition` if already resolved. Clears the rule's open-alert pointer (evalState) if it referenced this alert. Writes audit `alert.resolve`.

#### `POST /api/v1/alerts/:id/silence`
Silence an alert until a future timestamp (suppresses notifications; evaluation continues).
- **Auth:** editor + `write:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** `until` (ISO datetime string with offset)
- **Response:** serialized alert.
- **Notes:** `400 invalid_until` if `until` is not in the future; `409 invalid_transition` if already resolved. Publishes `silenced` event, writes audit `alert.silence`.

#### `GET /api/v1/alerts/:id/history`
State-transition timeline plus notification-delivery log for an alert.
- **Auth:** viewer + `read:alerts`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ alert, transitions: Array<{ at, type, detail? }>, notifications: Array<{ id, channelSourceId, kind, status, error, attempt, attemptedAt }> }`
- **Notes:** Transitions derived from the instance row (`fired`, `acknowledged`, `silenced_until`, `resolved`), sorted by timestamp.


---

### Realtime

The hub exposes Server-Sent Events (SSE, `text/event-stream`) streams, not WebSockets — despite "WS" phrasing elsewhere, no WebSocket upgrade route exists in this module; all live delivery is SSE with `Last-Event-ID` replay and periodic `: hb` heartbeat comments. Streams may authenticate via the normal session/bearer credentials **or** via a short-lived `?token=` ticket (EventSource cannot set headers, so ticket/resume/workspace also arrive as query params). Emitted frames use `id: <streamId>`, `event: <type>`, `data: <payload>`.

#### `POST /api/v1/realtime/ticket`
Issue a short-lived ticket authorizing SSE subscription to specific channels.
- **Auth:** any authenticated principal (`requireAuth`); every requested channel is authorized for the caller before a ticket is issued
- **Path params:** none
- **Query:** none
- **Body:** `channels: string[]` (each 1–200 chars; array length 1–20)
- **Response:** `201` with the created ticket object (`{ token, userId, channels, ... }` from `realtime.createTicket`)
- **Notes:** `403` if the caller is not authorized for any requested channel; mutating, so accepts `Idempotency-Key`.

#### `GET /api/v1/stream/:channel`
Open a generic SSE stream on an arbitrary hub channel.
- **Auth:** session cookie / `Bearer ibr_...`, or `?token=` ticket that lists this channel. With session/bearer, the channel's registered authorizer must pass; ticket channel scope is trusted (authorized at issuance)
- **Path params:** `channel` (string, 1–200)
- **Query:** `token?` (ticket), `lastEventId?` (resume point), `workspaceId?`
- **Response:** SSE stream (`text/event-stream`); replays from `Last-Event-ID` header or `?lastEventId=`, then live events; `retry: 3000`
- **Notes:** `401` if no credentials/ticket; `403` if unauthorized for the channel.

#### `GET /api/v1/alerts/stream`
Alias SSE stream for a workspace's alert channel (`alerts:<workspaceId>`).
- **Auth:** session/bearer (member of the workspace, via `alerts` authorizer) or ticket for the channel; workspace resolved from `X-Workspace-Id` or `?workspaceId=`
- **Path params:** none
- **Query:** `token?`, `lastEventId?`, `workspaceId?`
- **Response:** SSE stream
- **Notes:** `400 workspace_required` if neither `X-Workspace-Id` header nor `?workspaceId=` is supplied.

#### `GET /api/v1/notifications/stream`
Alias SSE stream for the caller's personal notification channel (`notifications:<userId>`).
- **Auth:** session/bearer (userId from `req.auth`) **or** `?token=` ticket (userId read from the ticket)
- **Path params:** none
- **Query:** `token?`, `lastEventId?`, `workspaceId?`
- **Response:** SSE stream
- **Notes:** `401` if no authenticated user and no valid ticket. Channel is fixed to the resolved user (`notifications:${userId}`).

---

### Workflows

All CRUD/read endpoints require a workspace (`X-Workspace-Id`). Guards: `read = requireRole('viewer') + requireScope('read:workflows')`; `write = requireRole('editor') + requireScope('write:workflows')`. Mutating requests accept `Idempotency-Key`. Workflow objects serialize with a computed `webhookUrl` (`${PUBLIC_URL}/api/v1/hooks/workflows/<token>`) only for webhook triggers.

#### `GET /api/v1/workflows`
List workspace workflows (cursor-paginated).
- **Auth:** read (viewer + `read:workflows`)
- **Path params:** none
- **Query:** `status?` `'active'|'paused'`; `sort?` `'created_at'|'name'` (default `created_at`); `limit?` int 1–MAX (default DEFAULT_LIMIT); `cursor?` string
- **Response:** `{ items: SerializedWorkflow[], nextCursor }` (ordered by `createdAt`/`id` desc)

#### `POST /api/v1/workflows`
Create a workflow (validates trigger + referential source/action targets, generates slug, syncs schedule).
- **Auth:** write (editor + `write:workflows`)
- **Path params:** none
- **Query:** none
- **Body:** `createWorkflowSchema`:
  - `name`: string 1–120
  - `description`: string ≤2000 (default `''`)
  - `trigger`: discriminated union on `type` — `{type:'schedule', cron: string 1–100, timezone: string 1–64 (default 'UTC')}` | `{type:'interval', everySeconds: int 5–86400}` | `{type:'webhook'}` (token is server-generated) | `{type:'alert', alertRuleId: uuid, on: 'fired'|'resolved'}`
  - `source`: union on `type` (default `{type:'none'}`) — `{type:'datasource', sourceId: uuid, query}` where `query` is union on `kind`: `{kind:'es', index: string 1–512, dsl: record (default {match_all:{}})}` | `{kind:'sql', text: string 1–20000}` | `{kind:'mongo', collection: string 1–255, filter: record}` | `{kind:'http', method: GET|POST|PUT|PATCH|DELETE (default GET), path: string ≤2048 (default '/')}`; or `{type:'saved_search', savedSearchId: uuid}`; or `{type:'none'}`
  - `transform`: nullable (default null) — `{language: 'python'|'nodejs', code: string 1–100000, timeoutMs: int 100–300000 (default 30000), memoryMb: int 16–1024 (default 256)}`
  - `action`: union on `type` — `{type:'slack', sourceId: uuid, channel: string 1–255, template: string ≤20000}` | `{type:'email', sourceId: uuid, to: email[] 1–50, subject: string 1–500, template}` | `{type:'telegram', sourceId: uuid, template}` | `{type:'webhook', url: url ≤2048, method: GET|POST|PUT|PATCH|DELETE (default POST), headers: record<string≤4096> (default {}), bodyTemplate: string (default '')}` | `{type:'index', sourceId: uuid, index: string 1–512}` | `{type:'k8s', targetId: uuid, operation: string 1–120, payload: record (default {})}`
  - `graph`: nullable record (React Flow layout, opaque; default null)
  - `concurrency`: `{policy: 'allow'|'skip'|'queue' (default 'allow'), max: literal 1 (default 1)}`
  - `retries`: int 0–5 (default 0)
  - `backoffSeconds`: int 0–3600 (default 60)
  - `dryRunDefault`: boolean (default false)
- **Response:** `201` SerializedWorkflow
- **Notes:** referential validation — `datasource` query kind must match source type (es→elasticsearch, sql→postgresql/mysql, mongo→mongodb, http→bearer); action sourceId type must match (slack→slack, email→email_smtp, telegram→telegram, index→elasticsearch). `400 wrong_source_type` on mismatch. Writes audit `workflow.create`.

#### `GET /api/v1/workflows/:id`
Fetch one workflow.
- **Auth:** read
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** SerializedWorkflow (`404` if not in workspace)

#### `PATCH /api/v1/workflows/:id`
Partial update (re-validates trigger/refs, re-slugs on name change, re-syncs schedule).
- **Auth:** write
- **Path params:** `id`
- **Query:** none
- **Body:** `patchWorkflowSchema` — every field of `createWorkflowSchema`, all optional
- **Response:** SerializedWorkflow. Writes audit `workflow.update` with changed field names. No-op patch returns existing unchanged.

#### `DELETE /api/v1/workflows/:id`
Delete a workflow and its runs; removes its schedule.
- **Auth:** write
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` (no content). Cascades delete of `workflowRuns`; writes audit `workflow.delete`.

#### `POST /api/v1/workflows/:id/enable`
Set workflow status to `active` (loop-generated: verb `enable` → status `active`).
- **Auth:** write
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** SerializedWorkflow. Re-syncs schedule; audit `workflow.enable`.

#### `POST /api/v1/workflows/:id/disable`
Set workflow status to `paused` (loop-generated: verb `disable` → status `paused`).
- **Auth:** write
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** SerializedWorkflow. Re-syncs schedule; audit `workflow.disable`.

#### `POST /api/v1/workflows/:id/run`
Manually enqueue a workflow run.
- **Auth:** write
- **Path params:** `id`
- **Query:** none
- **Body:** `{ dryRun?: boolean }` (whole body defaults to `{}`); falls back to workflow's `dryRunDefault`
- **Response:** `202` `{ runId, status }`

#### `GET /api/v1/workflows/:id/runs`
List runs for a workflow (cursor-paginated).
- **Auth:** read
- **Path params:** `id`
- **Query:** `status?` `'queued'|'running'|'success'|'error'|'skipped'|'canceled'`; `limit?` int 1–MAX (default DEFAULT_LIMIT); `cursor?` string
- **Response:** `{ items: SerializedRun[], nextCursor }` (each run includes `steps`, `output`/`outputRef`, `error`, `durationMs`, computed `actionPreview`)

#### `GET /api/v1/workflows/:id/runs/:runId`
Fetch a single run.
- **Auth:** read
- **Path params:** `id`, `runId`
- **Query:** none
- **Body:** none
- **Response:** SerializedRun (`404` if not found in workspace)

#### `GET /api/v1/workflows/:id/runs/:runId/logs`
SSE live log stream for a run (channel `workflow-run:<runId>`).
- **Auth:** read guards on the route; the `workflow-run` hub authorizer additionally allows any member of the run's workspace (malformed run UUID → `403`, not `500`). Ticket-based auth also possible via `?token=` per the shared SSE plumbing
- **Path params:** `id`, `runId`
- **Query:** SSE stream params (`token?`, `lastEventId?`, `workspaceId?`); `lastEventId` defaults to `'0-0'` so the whole buffered log replays
- **Response:** SSE stream (`text/event-stream`)

#### `POST /api/v1/workflows/:id/runs/:runId/cancel`
Cooperatively cancel a queued/running run.
- **Auth:** write
- **Path params:** `id`, `runId`
- **Query:** none
- **Body:** none
- **Response:** `202` `{ runId, canceling: true }`
- **Notes:** `409 run_finished` if the run is already in a terminal state. Sets a Redis cancel flag (1h TTL); if still `queued`, immediately marks it `canceled`.

#### `GET /api/v1/workflows/:id/metrics`
Rolling 24h run metrics for a workflow.
- **Auth:** read
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ runs24h, successRate, errorCount, avgDurationMs }` (successRate = 1 when no terminal runs)

#### `POST /api/v1/hooks/workflows/:webhookToken`
Public webhook ingress that triggers a workflow run — no session/workspace.
- **Auth:** token-based — the path `webhookToken` is looked up by its sha256 digest against `webhookTokenHash` (no session, no `X-Workspace-Id`); rate-limited to 120 req/min keyed per token
- **Path params:** `webhookToken`
- **Query:** none
- **Body:** arbitrary JSON, passed as the run context (`ctx`); may be null
- **Response:** `202` `{ runId, status }`
- **Notes:** `404 webhook` if no matching active webhook-trigger workflow; `409 workflow_paused` if the workflow is not `active`.


---

All routes are mounted under `/api/v1`. Unless noted, auth is a session cookie (`ibrahim_sid`) or `Bearer ibr_...` token, plus an `X-Workspace-Id` header. Read routes require role `viewer` + scope `read:pipelines`; write routes require role `editor` + scope `write:pipelines`. Mutating requests accept an `Idempotency-Key` header.

### Pipelines

#### `GET /projects`
List projects in the workspace.
- **Auth:** viewer + `read:pipelines`
- **Path params:** none
- **Query:** `limit` (int 1–MAX, default DEFAULT_LIMIT), `cursor` (string, opaque)
- **Body:** none
- **Response:** `{ items: Project[], nextCursor }`. Each project: `id, workspaceId, slug, name, gitConnectionId, repo, defaultBranch, framework, pipelineSource, branchRules, team, concurrencyLimit, autoCancelSuperseded, webhookUrl?, createdBy, createdAt, updatedAt`.
- **Notes:** `webhookUrl` included when the git connection's provider is known.

#### `POST /projects`
Create a project (autodetects framework, best-effort installs provider webhook, syncs schedules).
- **Auth:** editor + `write:pipelines`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–200), `gitConnectionId` (uuid), `repo` (string, `"org/name"`), `defaultBranch` (string 1–200, default `"main"`), `pipelineSource` (discriminated union on `type`: `{ type:'yaml', path (string, default '.ibrahim/pipeline.yml') }` or `{ type:'visual', definition (unknown, DAG-validated) }`; default yaml), `branchRules` (array ≤50 of `{ pattern (1–200), environment (1–100), autoDeploy (bool, default false) }`, default `[]`), `team` (string ≤200, optional), `concurrencyLimit` (int 1–20, default 1), `autoCancelSuperseded` (bool, default true)
- **Response:** `201` serialized project (with `webhookUrl`).
- **Notes:** Visual pipeline definitions are zod- and DAG-validated at write time. Framework detection and provider webhook install are best-effort and never block creation.

#### `GET /projects/:id`
Fetch a single project.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id` (project id)
- **Query:** none
- **Body:** none
- **Response:** serialized project (`webhookUrl` present if connection resolvable).

#### `PATCH /projects/:id`
Update a project (re-slugs on name change, re-syncs schedules).
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** partial of the create-project body, plus optional `framework` (string ≤100, nullable).
- **Response:** serialized project.
- **Notes:** Changing `gitConnectionId` or `pipelineSource` re-validates them; a name change regenerates the slug.

#### `DELETE /projects/:id`
Delete a project, its runs, secrets, schedules, and provider webhook.
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** Provider webhook removal is best-effort; all vault secrets and pipeline runs for the project are deleted.

#### `GET /projects/:id/branches`
List repo branches via the provider driver.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ items: Branch[] }` (proxied from provider).

#### `GET /projects/:id/commits`
List repo commits merged with each commit's latest run status.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `branch` (string ≤200, optional; defaults to project default branch), `limit` (int 1–100, default 20)
- **Body:** none
- **Response:** `{ items: [{ ...commit, run: { id, number, status } | null }] }`.

#### `GET /projects/:id/secrets`
List secret keys (env vars) for the project.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ items: string[] }` (key names only; values stay in the vault).

#### `PUT /projects/:id/secrets`
Set (upsert) a project secret.
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** `key` (string, regex `^[A-Za-z_][A-Za-z0-9_]{0,127}$`), `value` (string ≤65536)
- **Response:** `204` no content.

#### `DELETE /projects/:id/secrets/:key`
Delete a project secret.
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`, `key`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.

#### `GET /projects/:id/runs`
List pipeline runs for a project.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `limit` (int 1–MAX, default DEFAULT_LIMIT), `cursor` (string), `status` (`queued|building|ready|error|canceled`, optional), `branch` (string ≤200, optional)
- **Body:** none
- **Response:** `{ items: Run[], nextCursor }`. Each run: `id, projectId, number, trigger, commit, status, jobs, startedAt, finishedAt, durationMs, artifactRefs, error, createdAt`.

#### `POST /projects/:id/runs`
Manually dispatch a run (resolves the commit up front).
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** `branch` (string ≤200, optional; default = project default branch), `sha` (string ≤64, optional; if given uses that commit, else branch HEAD). Body optional (defaults to `{}`).
- **Response:** `202` serialized run.
- **Notes:** Fails `400 empty_branch` if the branch has no commits.

#### `GET /runs/:runId`
Fetch a single run.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `runId`
- **Query:** none
- **Body:** none
- **Response:** serialized run.

#### `POST /runs/:runId/cancel`
Cancel a queued or building run.
- **Auth:** editor + `write:pipelines`
- **Path params:** `runId`
- **Query:** none
- **Body:** none
- **Response:** `202 { runId, canceling: true }`.
- **Notes:** Sets a cooperative cancel flag in Redis (TTL 1h); the runner kills live containers. `409 run_finished` if the run is not queued/building. Queued runs are marked canceled immediately.

#### `POST /runs/:runId/retry`
Retry a finished run as a new numbered run for the same commit.
- **Auth:** editor + `write:pipelines`
- **Path params:** `runId`
- **Query:** none
- **Body:** none
- **Response:** `202` serialized (new) run.
- **Notes:** `409 run_active` if the source run is still queued/building. History is preserved.

#### `GET /runs/:runId/logs`
SSE stream of live/buffered run logs.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `runId`
- **Query:** `lastEventId` (SSE resume id; defaults to `0-0`, i.e. replays the whole buffered log)
- **Body:** none
- **Response:** Server-Sent Events stream over channel `pipeline-run:<runId>`.
- **Notes:** Any workspace member may subscribe to the `pipeline-run` realtime channel.

#### `GET /runs/:runId/artifacts`
List artifacts produced by a run.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `runId`
- **Query:** none
- **Body:** none
- **Response:** `{ items: Artifact[] }` (resolved from the run's `artifactRefs`).

#### `GET /projects/:id/badge.svg`
Status badge SVG for the project's latest run.
- **Auth:** public (no auth)
- **Path params:** `id`
- **Query:** `branch` (string ≤200, optional)
- **Body:** none
- **Response:** `image/svg+xml` badge, `cache-control: public, max-age=60`. Status is `none` when the id is not a valid UUID or no runs exist.

### Pipelines — Git

#### `GET /git-connections`
List git connections in the workspace.
- **Auth:** viewer + `read:pipelines`
- **Path params:** none
- **Query:** `limit` (int 1–MAX, default DEFAULT_LIMIT), `cursor` (string)
- **Body:** none
- **Response:** `{ items: Connection[], nextCursor }`. Each: `id, workspaceId, provider, authType, accountLogin, scopes, baseUrl, token: { set: true }, createdBy, createdAt, updatedAt`.
- **Notes:** Token is masked (`{ set: true }`); plaintext never leaves the vault.

#### `POST /git-connections`
Create a git connection (validates the token against the provider first).
- **Auth:** editor + `write:pipelines`
- **Path params:** none
- **Query:** none
- **Body:** `provider` (`github|gitlab|bitbucket`), `authType` (`oauth|pat`), `token` (string 1–4096, write-only → vault), `baseUrl` (url, optional)
- **Response:** `201` serialized connection.
- **Notes:** `400 git_token_invalid` if the provider rejects the token. `accountLogin` and `scopes` are resolved from the provider (`whoami`). Token is stored in the vault, not the DB.

#### `DELETE /git-connections/:id`
Delete a git connection.
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** `409 connection_in_use` (with dependent `projects`) if any project still references it.

#### `GET /git-connections/:id/repos`
List repos accessible via the connection (repo browser for project creation).
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `search` (string ≤200, optional)
- **Body:** none
- **Response:** `{ items: Repo[] }` (proxied from provider).

### Pipelines — Edge/Analytics

#### `GET /projects/:id/domains`
List custom domains attached to a project.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ items: Domain[] }`. Each: `id, projectId, domain, branch, status, sslStatus, verificationRecord, addedAt, updatedAt`.

#### `POST /projects/:id/domains`
Add a custom domain to a project (issues a DNS verification record).
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** `domain` (string 3–253, domain regex), `branch` (string 1–200, default `"main"`)
- **Response:** `201` serialized domain (with generated TXT `verificationRecord`).
- **Notes:** `409 domain_taken` if the domain is already registered (globally unique). Domain is lowercased.

#### `DELETE /domains/:id`
Remove a custom domain.
- **Auth:** editor + `write:pipelines`
- **Path params:** `id` (domain id)
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** `404` if not found in the workspace.

#### `POST /domains/:id/verify`
Verify domain ownership via DNS TXT (with CNAME fallback).
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized domain plus `verified` (bool) and `detail` (string, present when not verified).
- **Notes:** Checks the TXT record; falls back to CNAME pointing at the edge host. SSL issuance remains pending. `404` if not found.

#### `GET /firewall-rules`
List firewall rules in the workspace.
- **Auth:** viewer + `read:pipelines`
- **Path params:** none
- **Query:** `limit` (int 1–MAX, default DEFAULT_LIMIT), `cursor` (string)
- **Body:** none
- **Response:** `{ items: Rule[], nextCursor }`. Each: `id, name, matchType, matchValue, action, active, hits, createdAt, updatedAt`.

#### `POST /firewall-rules`
Create a firewall rule.
- **Auth:** editor + `write:pipelines`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–200), `matchType` (`ip|country|path|ua`), `matchValue` (string 1–500), `action` (`block|allow|challenge`), `active` (bool, default true)
- **Response:** `201` serialized rule.

#### `PATCH /firewall-rules/:id`
Update a firewall rule.
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** partial of the create-rule body.
- **Response:** serialized rule.
- **Notes:** `404` if not found.

#### `DELETE /firewall-rules/:id`
Delete a firewall rule.
- **Auth:** editor + `write:pipelines`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** `404` if not found.

#### `POST /beacon/:projectToken`
Analytics ingress beacon from visitor browsers.
- **Auth:** public — keyed by the project's webhook token in the path (no session).
- **Path params:** `projectToken` (project webhook token)
- **Query:** none
- **Body:** `path` (string 1–2000), `referrer` (string ≤2000, optional), `visitorId` (string ≤128, optional), `device` (string ≤50, optional), `browser` (string ≤50, optional), `country` (string ≤2, optional). Body optional (defaults to `{}`, but `path` is required).
- **Response:** `204` no content.
- **Notes:** Rate-limited 600/min per token. `404` if the token matches no project. Missing `visitorId` derives a sessionless id from ip+UA+UTC-day; missing `device`/`browser` classified from the UA; missing `country` read from `cf-ipcountry`/`x-vercel-ip-country` headers.

#### `GET /projects/:id/analytics/summary`
Traffic summary for a project over a range.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `range` (`7d|30d|90d`, default `7d`)
- **Body:** none
- **Response:** `{ range, visitors, pageviews, bounce }` (bounce = single-pageview visitors ÷ visitors, rounded to 2 dp).

#### `GET /projects/:id/analytics/timeseries`
Daily visitors and pageviews over a range.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `range` (`7d|30d|90d`, default `7d`)
- **Body:** none
- **Response:** `{ range, items: [{ day (YYYY-MM-DD), visitors, pageviews }] }`.

#### `GET /projects/:id/analytics/pages`
Top pages breakdown (grouped by `path`). Generated by the `breakdown('path')` helper.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `range` (`7d|30d|90d`, default `7d`)
- **Body:** none
- **Response:** `{ range, items: [{ key, pageviews, visitors }] }`, top 20, null keys filtered out.

#### `GET /projects/:id/analytics/referrers`
Top referrers breakdown (grouped by `referrer`). Generated by `breakdown('referrer')`.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `range` (`7d|30d|90d`, default `7d`)
- **Body:** none
- **Response:** `{ range, items: [{ key, pageviews, visitors }] }`, top 20, null keys filtered.

#### `GET /projects/:id/analytics/devices`
Device breakdown (grouped by `device`). Generated by `breakdown('device')`.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `range` (`7d|30d|90d`, default `7d`)
- **Body:** none
- **Response:** `{ range, items: [{ key, pageviews, visitors }] }`, top 20, null keys filtered.

#### `GET /projects/:id/analytics/geo`
Geo breakdown (grouped by `country`). Generated by `breakdown('country')`.
- **Auth:** viewer + `read:pipelines`
- **Path params:** `id`
- **Query:** `range` (`7d|30d|90d`, default `7d`)
- **Body:** none
- **Response:** `{ range, items: [{ key, pageviews, visitors }] }`, top 20, null keys filtered.

### Pipelines — Webhooks

#### `POST /hooks/git/:provider/:projectToken`
Receive git provider events (push/PR/tag) and enqueue pipeline runs.
- **Auth:** webhook-signature — no session. HMAC-verified against the project's webhook token: GitHub/Bitbucket via `X-Hub-Signature-256` (`sha256=<hex>` over the raw body); GitLab via constant-time `X-Gitlab-Token` compare.
- **Path params:** `provider` (`github|gitlab|bitbucket`), `projectToken` (project webhook token)
- **Query:** none
- **Body:** raw provider webhook JSON payload (parsed as a buffer for HMAC, then JSON-parsed after verification). Event kind read from provider headers (`X-GitHub-Event`, `X-Gitlab-Event`, `X-Event-Key`).
- **Response:** `202 { runId, number, status }` when a run is enqueued; `202 { ignored: true, reason }` when the event is not run-worthy or no branch rule matches.
- **Notes:** Rate-limited 120/min per token. `404 webhook` if the token/provider don't match a project. `401` on signature failure. `400 invalid_payload` on non-JSON body. Push events must match a configured `branchRule` (when any exist). For PR events with `autoCancelSuperseded`, queued/building PR runs on the same branch are superseded/canceled.


---

### Deployments

All paths are prefixed with `/api/v1`. Auth via session cookie `ibrahim_sid` or `Bearer ibr_...`, plus the `X-Workspace-Id` header. Mutating requests accept an `Idempotency-Key` header. Roles/scopes come from the shared `read` (`viewer` + `read:deployments`) and `write` (`editor` + `write:deployments`) preHandler guards.

Shared list query (used by `/deploy-targets`, `/services-deploy`, `/secret-groups`):
- `limit` (int 1–100, default from `DEFAULT_LIMIT`)
- `cursor` (opaque string, keyset pagination over `createdAt`/`id`)

Environments enum: `dev` | `staging` | `production`. Target types: `kubernetes` | `docker_swarm` | `ssh` | `vercel` | `railway`. Strategies: `rolling` | `blue_green` | `canary`. Deployment statuses: `pending` | `in_progress` | `healthy` | `unhealthy` | `rolled_back` | `failed`.

#### Deploy Targets

#### `GET /api/v1/deploy-targets`
List deploy targets in the workspace.
- **Auth:** viewer + `read:deployments`
- **Path params:** none
- **Query:** `limit` (int 1–100, default DEFAULT_LIMIT), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: [serializedTarget], nextCursor }`. Each target: `id`, `workspaceId`, `name`, `type`, `config`, `secrets` (map of vault key → `{ set: true }`), `createdBy`, `createdAt`, `updatedAt`.
- **Notes:** Secret presence flags come from `vault.listKeys('deployment', id)`; values are never returned.

#### `POST /api/v1/deploy-targets`
Create a deploy target.
- **Auth:** editor + `write:deployments`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–200), `type` (enum target types), `config` (record, default `{}`), `secrets` (partial object, default `{}`) with optional `kubeconfig` (string ≤256KB), `sshKey` (string ≤64KB), `sshPassword` (string ≤1024), `token` (string ≤4096).
- **Response:** 201, serialized target (secret keys reflect the submitted `secrets` object; `isDefault` is true when this is the workspace's first target).
- **Notes:** Per-type validation on create: `kubernetes` requires `secrets.kubeconfig`; `ssh` requires `config.host` + `config.user` and one of `secrets.sshKey`/`secrets.sshPassword`; `vercel`/`railway` require `secrets.token`; `agent` requires `config.nodeId` (an enrolled Fleet Agent node) and takes **no secret** — the node's enrollment is the credential. Non-empty secret strings are written to the vault under (`deployment`, targetId, key).

#### `GET /api/v1/deploy-targets/:id`
Fetch one deploy target.
- **Auth:** viewer + `read:deployments`
- **Path params:** `id` (target id)
- **Query:** none
- **Body:** none
- **Response:** serialized target with secret presence flags from the vault.

#### `PATCH /api/v1/deploy-targets/:id`
Update a deploy target's name, config, and/or secrets.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** `name` (string 1–200, optional), `config` (record, optional), `secrets` (partial secrets object, optional).
- **Response:** serialized target (secret flags from vault after write).
- **Notes:** Validates against the existing target `type` (create-only secret requirements are skipped). Supplied secrets are upserted into the vault; `config`/`name` updated only when present.

#### `DELETE /api/v1/deploy-targets/:id`
Delete a deploy target.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** 204 no content.
- **Notes:** 409 `target_in_use` (with `serviceId`) if any deployable service references it. On delete, `vault.removeAll('deployment', id)` purges all target secrets.

#### `POST /api/v1/deploy-targets/:id/test`
Test connectivity/credentials for a target via its driver.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** driver test result object (includes `ok`).
- **Notes:** Reads all target secrets from the vault (`vault.getAll('deployment', id)`) and passes them to the type-specific deploy driver's `test`.

#### `POST /api/v1/deploy-targets/:id/default`
Make this the workspace's default deploy target.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized target with `isDefault: true`.
- **Notes:** At most one target per workspace may hold the flag — a partial unique index enforces it, and the switch clears every other row in the same transaction. The first target a workspace creates gets the flag automatically. `POST /applications` and `POST /applications/:id/environments` fall back to it when no `targetId` is given, and `provisionApplication` falls back to it (writing the choice onto the environment) for applications created before the wizard asked. Resolution order: the flagged target, else the workspace's only target, else none.

#### `POST /api/v1/deploy-targets/:id/approve-script`
Approve one service's deploy script for a Fleet Agent target (dual control).
- **Auth:** admin + `write:deployments`
- **Path params:** `id` (target id, must be type `agent`)
- **Query:** none
- **Body:** `serviceId` (uuid) — a deployable service whose `targetId` is this target.
- **Response:** serialized target; `config.scriptApprovals[serviceId]` holds `{ approvedBy, approvedAt, scriptHash }`.
- **Notes:** `run-script` is a DUAL_CONTROL command action and an unattended rollout has no one to ask, so the second approval is taken in advance and pinned to a sha256 of `deployConfig.deployScript`. The driver recomputes that hash at deploy time: an edited script no longer matches and the deploy fails closed with `approval_required` rather than running unreviewed code on the host. 400 `not_an_agent_target`, 400 `service_target_mismatch`, 400 `no_deploy_script`, 409 `approval_self` when the approver created the service. Unnecessary on a node whose policy does not list `run-script` under `requiresApproval`.

#### Deployable Services

#### `GET /api/v1/services-deploy`
List deployable services.
- **Auth:** viewer + `read:deployments`
- **Path params:** none
- **Query:** `limit` (int 1–100), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: [serializedService], nextCursor }`. Each service: `id`, `workspaceId`, `slug`, `name`, `projectId`, `targetId`, optional `target` (`{ id, name, type }`), `strategy`, `canary`, `healthCheck`, `deployConfig`, `autoRollback`, `createdBy`, `createdAt`, `updatedAt`.

#### `POST /api/v1/services-deploy`
Create a deployable service.
- **Auth:** editor + `write:deployments`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–200), `projectId` (uuid, nullable/optional), `targetId` (uuid), `strategy` (enum, default `rolling`), `canary` (nullable/optional; `{ steps: [{ weightPct int 1–100, holdMinutes 0–1440 }] }`, 1–10 steps), `healthCheck` (nullable discriminated union on `type`: `http` = `{ path default "/", port 1–65535, host?, intervalSeconds default 10, failureThreshold default 3 }`, `tcp` = `{ port, host?, intervalSeconds, failureThreshold }`; default `null`), `deployConfig` (record, default `{}`), `autoRollback` (bool, default false). Refinement: `canary` strategy requires `canary`.
- **Response:** 201, serialized service (with resolved `target`).
- **Notes:** `targetId` is validated to exist in the workspace; `slug` is derived from `name` via `uniqueServiceSlug`.

#### `GET /api/v1/services-deploy/:id`
Fetch one deployable service.
- **Auth:** viewer + `read:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized service; `target` included if the referenced target still resolves.

#### `PATCH /api/v1/services-deploy/:id`
Update a deployable service.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** all `serviceBase` fields optional: `name`, `projectId`, `targetId`, `strategy`, `canary`, `healthCheck`, `deployConfig`, `autoRollback`. Refinement: setting `strategy=canary` with `canary=null` is rejected.
- **Response:** serialized service.
- **Notes:** If `targetId` changes it must resolve. `strategy=canary` requires an effective (existing or new) `canary` config (400 `canary_steps_required`). Renaming regenerates `slug` via `uniqueServiceSlug`.

#### `DELETE /api/v1/services-deploy/:id`
Delete a deployable service and all its dependents.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** 204 no content.
- **Notes:** Cascades: sweeps vault secrets for each env var (`vault.removeAll('env_var', id)`) and secret group (`vault.removeAll('secret_group', id)`), then deletes the service's env vars, secret groups, and deployments before the service row.

#### `GET /api/v1/services-deploy/:id/timeline`
Show the live commit/version per environment for a service.
- **Auth:** viewer + `read:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ environments: <serviceTimeline result> }`.

#### Deployments

#### `POST /api/v1/services-deploy/:id/deploy`
Trigger a manual deployment of a service.
- **Auth:** editor + `write:deployments`
- **Path params:** `id` (service id)
- **Query:** none
- **Body:** `environment` (enum), `version` (string 1–200), `commitSha` (string ≤64, default `""`).
- **Response:** 202, serialized deployment: `id`, `serviceId`, `environment`, `version`, `commitSha`, `status`, `strategy`, `triggeredBy`, `startedAt`, `finishedAt`, `logRef`, `error`, `createdAt`.
- **Notes:** `triggeredBy` recorded as `{ kind: 'manual', userId }`.

#### `GET /api/v1/deployments`
List deployments in the workspace.
- **Auth:** viewer + `read:deployments`
- **Path params:** none
- **Query:** `serviceId` (uuid, optional), `environment` (enum, optional), `status` (enum deployment statuses, optional), `limit` (int 1–200, default 50), `cursor` (string, optional).
- **Body:** none
- **Response:** `{ items: [serializedDeployment], nextCursor }`.

#### `GET /api/v1/deployments/:id`
Fetch one deployment.
- **Auth:** viewer + `read:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized deployment.

#### `GET /api/v1/deployments/:id/logs`
Stream live deployment logs over SSE.
- **Auth:** viewer + `read:deployments`
- **Path params:** `id`
- **Query:** `lastEventId` (optional; defaults to `0-0` to replay the full buffered log)
- **Body:** none
- **Response:** SSE stream on channel `deployment:<id>`.
- **Notes:** Channel authorization allows any member of the deployment's workspace to subscribe.

#### `POST /api/v1/deployments/:id/rollback`
Roll back by creating a new deployment of the previous healthy version.
- **Auth:** editor + `write:deployments`
- **Path params:** `id` (deployment to roll back from)
- **Query:** none
- **Body:** none
- **Response:** 202, serialized deployment (the new rollback deployment).
- **Notes:** 409 `deployment_active` if source is `pending`/`in_progress`; 409 `no_rollback_target` if no prior healthy deployment exists. New deployment's `triggeredBy` is `{ kind: 'rollback', fromDeploymentId }`.

#### Env Vars

#### `GET /api/v1/services-deploy/:id/env-vars`
List env vars for a service in a given environment.
- **Auth:** viewer + `read:deployments`
- **Path params:** `id` (service id)
- **Query:** `environment` (enum, required)
- **Body:** none
- **Response:** `{ items: [{ key, isSecret, updatedAt, ...}] }` where secret vars expose `set: true` and plain vars expose `value`.
- **Notes:** Secret values are write-only; plaintext is never returned for secrets.

#### `PUT /api/v1/services-deploy/:id/env-vars`
Upsert a batch of env vars for an environment.
- **Auth:** editor + `write:deployments`
- **Path params:** `id` (service id)
- **Query:** `environment` (enum, required)
- **Body:** `vars` (array 1–200 of `{ key (matches `^[A-Za-z_][A-Za-z0-9_]{0,127}$`), value (string ≤65536), isSecret (bool, default false) }`).
- **Response:** `{ updated: <count> }`.
- **Notes:** Upsert on (`serviceId`, `environment`, `key`). For `isSecret`, the row `value` is nulled and the plaintext is stored in the vault under (`env_var`, rowId, `value`); switching a secret back to plain removes the vault entry.

#### `DELETE /api/v1/services-deploy/:id/env-vars/:key`
Delete a single env var in an environment.
- **Auth:** editor + `write:deployments`
- **Path params:** `id` (service id), `key`
- **Query:** `environment` (enum, required)
- **Body:** none
- **Response:** 204 no content.
- **Notes:** Purges the corresponding vault entry via `vault.removeAll('env_var', rowId)`.

#### Secret Groups

#### `GET /api/v1/secret-groups`
List secret groups in the workspace.
- **Auth:** viewer + `read:deployments`
- **Path params:** none
- **Query:** `limit` (int 1–100), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: [serializedGroup], nextCursor }`. Each group: `id`, `workspaceId`, `name`, `scope`, `projectId`, `serviceId`, `keys` (array of `{ key, set: true }`), `createdAt`, `updatedAt`.
- **Notes:** Key presence flags from `vault.listKeys('secret_group', id)`; values are write-only.

#### `POST /api/v1/secret-groups`
Create a secret group.
- **Auth:** editor + `write:deployments`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–200), `scope` (enum `workspace` | `project` | `service`), `projectId` (uuid, nullable/optional), `serviceId` (uuid, nullable/optional). Refinement: `project` scope requires `projectId`; `service` scope requires `serviceId`.
- **Response:** 201, serialized group (with empty `keys`).
- **Notes:** For `service` scope the `serviceId` is validated to exist. `projectId`/`serviceId` are only persisted when they match the scope.

#### `GET /api/v1/secret-groups/:id`
Fetch one secret group.
- **Auth:** viewer + `read:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized group with key presence flags from the vault.

#### `PATCH /api/v1/secret-groups/:id`
Rename a secret group.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** `name` (string 1–200, required).
- **Response:** serialized group.

#### `DELETE /api/v1/secret-groups/:id`
Delete a secret group.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** 204 no content.
- **Notes:** `vault.removeAll('secret_group', id)` purges all group secrets before the row is deleted.

#### `PUT /api/v1/secret-groups/:id/keys`
Upsert a single write-only secret key/value into a group.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`
- **Query:** none
- **Body:** `key` (matches `^[A-Za-z_][A-Za-z0-9_]{0,127}$`), `value` (string ≤65536).
- **Response:** 204 no content.
- **Notes:** Value is written to the vault under (`secret_group`, id, key); never readable via the API.

#### `DELETE /api/v1/secret-groups/:id/keys/:key`
Delete a single key from a secret group.
- **Auth:** editor + `write:deployments`
- **Path params:** `id`, `key`
- **Query:** none
- **Body:** none
- **Response:** 204 no content.
- **Notes:** Removes the vault entry `vault.remove('secret_group', id, key)`.

#### Deployment Events

#### `GET /api/v1/events/deployments`
Query the deployment event stream (from the Elasticsearch event store).
- **Auth:** viewer + `read:deployments`
- **Path params:** none
- **Query:** `from` (ISO datetime with offset, optional; defaults to `to` minus 7 days), `to` (ISO datetime with offset, optional; defaults to now), `serviceId` (uuid, optional).
- **Body:** none
- **Response:** `{ items: [{ time, kind, deploymentId, payload }], from, to }`.
- **Notes:** Filtered to the workspace and `resourceType=deployment`; up to 1000 hits sorted ascending by `@timestamp`. If the event store is unreachable it degrades to `{ items: [], from, to }`.


---

### API Builder

Mounted under `/api/v1`. All routes use the standard workspace auth (session cookie `ibrahim_sid` or `Bearer ibr_...`) plus the `X-Workspace-Id` header. Read routes are guarded by `requireRole('viewer')` + `requireScope('read:endpoints')`; write/mutating routes by `requireRole('editor')` + `requireScope('write:endpoints')`. Mutating requests accept an `Idempotency-Key`.

#### `GET /api/v1/api-collections`
List API collections in the workspace (cursor-paginated).
- **Auth:** viewer + `read:endpoints`
- **Path params:** none
- **Query:** `limit` (int 1..MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (string, optional)
- **Body:** none
- **Response:** `{ items: Collection[], nextCursor: string|null }`. Each collection: `{ id, workspaceId, name, items, createdBy, createdAt, updatedAt }`.
- **Notes:** Ordered by `createdAt desc, id desc`.

#### `POST /api/v1/api-collections`
Create a collection with an item tree.
- **Auth:** editor + `write:endpoints`
- **Path params:** none
- **Query:** none
- **Body (`createCollectionSchema`):** `name` (string 1..200), `items` (item tree array, max 500, default `[]`), `variables` (CollectionVariable[] max 200, optional). Each item is a discriminated union on `type`:
  - `http`: `id` (str 1..100), `name` (str 1..200), `method` (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS), `url` (str ≤4000, default `''`), `headers` (KeyValue[] max 100), `query` (KeyValue[] max 100), `body` (str ≤1,000,000, optional), `auth` (`itemAuthSchema`, default none), `postResponse` (ExtractRule[] max 50, optional). KeyValue = `{ name (1..200), value (≤8000), enabled (bool, default true) }`.
  - `sql`: `id`, `name`, `datasourceId` (uuid), `query` (str ≤100,000, default `''`), `params` (record of string|number|boolean, default `{}`).
  - `folder`: `id`, `name`, `children` (recursive item[] max 500).
- **`itemAuthSchema`** — discriminated union on `type` (all string fields support `{{var}}` templating, resolved at send time):
  - `none`
  - `bearer`: `token` (str ≤8000)
  - `basic`: `username` (str ≤400), `password` (str ≤400)
  - `apiKey`: `key` (str ≤400), `value` (str ≤8000), `in` (header|query, default header)
  - `oauth2`: `accessToken` (opt ≤8000), `tokenUrl` (opt url), `clientId` (opt), `clientSecret` (opt), `scope` (opt)
- **`ExtractRule`** = `{ varName (identifier), scope (global|collection|environment), path (str ≤400 — dot/bracket path into the JSON response, e.g. `data.access_token`) }`. On a successful send the server (or client) reads `path` from the response body and writes it into the named variable in `scope`.
- **`CollectionVariable`** = `{ key (identifier), value (str ≤8000), secret (bool, default false), enabled (bool, default true) }`.
- **Response:** `201` serialized collection.

#### `GET /api/v1/api-collections/:id`
Fetch one collection.
- **Auth:** viewer + `read:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized collection.
- **Notes:** `404 api collection` if not in workspace.

#### `PATCH /api/v1/api-collections/:id`
Rename a collection.
- **Auth:** editor + `write:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body (`patchCollectionSchema`):** `name` (str 1..200, optional).
- **Response:** serialized collection.
- **Notes:** Only `name` is patchable here; item tree is replaced via the `/items` route.

#### `DELETE /api/v1/api-collections/:id`
Delete a collection.
- **Auth:** editor + `write:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.

#### `PUT /api/v1/api-collections/:id/items`
Full-tree replace of a collection's items.
- **Auth:** editor + `write:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body (`putItemsSchema`):** `items` (item tree array, max 500 — same item union as create).
- **Response:** serialized collection.
- **Notes:** Wholesale replace, matching the frontend editing model.

#### `PUT /api/v1/api-collections/:id/variables`
Replace a collection's variable set (collection scope).
- **Auth:** editor + `write:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body (`putVariablesSchema`):** `variables` (CollectionVariable[] max 200).
- **Response:** serialized collection.
- **Notes:** Wholesale replace. `secret: true` values are stored in the vault and masked on read (returned as `{ set: true }` in place of `value`).

#### `POST /api/v1/api-collections/:id/share`
Share a collection with a member, or mint a public read-only link.
- **Auth:** editor + `write:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body (`shareCollectionSchema`):** `email` (opt — the workspace member to grant), `access` (view|edit, default view), `link` (bool, default false — when true and no `email`, returns a `linkToken`).
- **Response:** `{ collectionId, members: [{ userId, email, access }], linkToken: string|null }`.
- **Notes:** `email` must resolve to a member of the same workspace, else `404 user`. Writes a `collection.share` audit event.

#### `GET /api/v1/api-collections/:id/share`
Read the current share state.
- **Auth:** viewer + `read:endpoints`
- **Response:** same `CollectionShare` shape as above.

#### `DELETE /api/v1/api-collections/:id/share/:userId`
Revoke a member's access (or `:userId=link` to disable the public link).
- **Auth:** editor + `write:endpoints`
- **Response:** updated `CollectionShare`.

#### `POST /api/v1/api-collections/import`
Import a Postman collection into a new collection.
- **Auth:** editor + `write:endpoints`
- **Path params:** none
- **Query:** none
- **Body (`importCollectionSchema`):** `format` (literal `'postman'`), `data` (record of unknown — raw Postman v2.x collection JSON).
- **Response:** `201` serialized collection.
- **Notes:** Maps Postman v2.1 into the item tree: folders (items with an `item[]`), http requests (method/url/headers/raw body), and bearer auth (collection-level auth inherited by requests that don't override it). Rejects with `400 invalid_postman` if `info`/`item[]` are missing.

#### `POST /api/v1/api-requests/:id/send`
Execute a saved request (SQL or HTTP) from a collection via the proxy.
- **Auth:** editor + `write:endpoints`
- **Path params:** `id` (the request item's `id`, located across all workspace collection trees)
- **Query:** none
- **Body (`sendRequestSchema`):**
  - `params` (record of string|number|boolean, default `{}` — overrides SQL params at send time)
  - `timeoutMs` (int 1..30,000, optional)
  - `variables` (record of string→string, optional — the resolved variable map the caller substituted `{{key}}` from; used for auditing and cache-vary)
  - `environmentId` (str, optional — the environment the caller resolved against)
  - `overrides` (`sendOverridesSchema`, optional — a fully-resolved request the server applies over the stored one, so variable substitution done client-side is honored): `url` (str ≤4000), `headers` (KeyValue[]), `query` (KeyValue[]), `body` (str), `auth` (`itemAuthSchema`). Any field present replaces the stored value for this send only (not persisted).
- **Response:**
  - SQL request: query-proxy execution result (rows/columns/rowCount).
  - HTTP request: `{ status, statusText, headers, body (text), elapsedMs, sizeBytes }`.
- **Notes:** `404 api request` if not found. When `overrides` is supplied, its url/headers/query/body/auth take precedence over the stored item (the server does **not** re-resolve `{{vars}}` — resolution already happened client-side against the active environment). Absent overrides, the server substitutes `variables` into the stored request. SQL requests require a postgresql/mysql datasource and bind `:param` placeholders (declared params merged with body overrides). HTTP requests go through the SSRF guard (`guardedFetch`) which denies private ranges unless allowlisted; the resolved auth (`bearer`/`basic`/`apiKey`/`oauth2`), enabled headers and enabled query params are applied; default timeout 30s. Post-response extraction (`item.postResponse`) is currently applied client-side; the `variables` echo lets a future server-side runner persist extracted values.

#### `POST /api/v1/api-requests/send`
Execute an HTTP request that is not stored anywhere (the API catalog's "Try it").
- **Auth:** editor + `write:endpoints`
- **Path params:** none
- **Query:** none
- **Body (`adhocSendSchema`):** `method` (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS), `url` (str ≤4000), `headers` (KeyValue[] ≤100, default `[]`), `query` (KeyValue[] ≤100, default `[]`), `body` (str ≤1,000,000, optional), `auth` (`itemAuthSchema`, default `{type:'none'}`), `variables` (record of string→string, optional — substituted into every field server-side), `timeoutMs` (int 1..30,000, optional).
- **Response:** `{ status, statusText, headers, body (text), elapsedMs, sizeBytes }` — the same shape the stored send returns.
- **Notes:** Runs the same `sendHttp` as `POST /api-requests/:id/send`, so the SSRF guard (`guardedFetch`), the auth application (`bearer`/`basic`/`apiKey`/`oauth2`, including the oauth2 client-credentials grant) and the 30s default timeout are the shipped ones — there is deliberately no second outbound path. It exists because documenting an operation is not the same act as saving a request: the catalog's "Try it" has no collection item to name, and without this the only way to exercise a documented endpoint server-side was to persist a request first. Nothing is stored; `404 api request` cannot occur.

#### `POST /api/v1/endpoints`
Deploy a new runtime endpoint (goes live: not-deployed → deploying → deployed).
- **Auth:** editor + `write:endpoints`
- **Path params:** none
- **Query:** none
- **Body (`deployEndpointSchema`):**
  - `requestId` (str ≤100, optional — links back to a collection request item)
  - `path` (str 1..500 — canonicalized to `/x/...`)
  - `method` (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)
  - `source` (`endpointSourceSchema`): `kind` (literal `'sql'`), `datasourceId` (uuid), `mode` (read|write, default read), `query` (str ≤100,000 — required for `read`), `statements` (array ≤20 of str, each ≤100,000 — required for `write`, run in order in one transaction), `params` (array max 50 of `{ name (identifier), in (query|path|body), type (string|number|boolean, default string), required (bool, default false) }`)
  - `auth` (`endpointAuthInputSchema`, default `{mode:'none'}`): union on `mode`:
    - `none`
    - `jwt`: `algorithm` (HS256|RS256|ES256), `issuer` (opt), `audience` (opt), `secret` (opt ≤100,000), `jwksUrl` (opt url). HS256 requires `secret`; RS256/ES256 require a PEM `secret` or a `jwksUrl`.
    - `keycloak`: `url` (url), `realm` (str 1..200), `clientId` (str 1..200), `requiredRole` (opt)
  - `cache` (`endpointCacheSchema`, default `{}`): `enabled` (bool, default false), `ttlSeconds` (1..86,400, default 60), `strategy` (in-memory|redis, default in-memory), `varyByQuery` (bool, default true), `varyByAuth` (bool, default false)
  - `cors` (`endpointCorsSchema`, default `{}`): `origins` (str[] max 50), `methods` (method[] max 10), `headers` (str[] max 50), `credentials` (bool, default false), `maxAgeSeconds` (0..86,400, default 600)
  - `environment` (production|staging, default production)
  - `rateLimitRps` (int 1..10,000, default 100)
- **Response:** `201` serialized endpoint (`{ id, workspaceId, requestId, path, method, source, auth, cache, cors, environment, status, rateLimitRps, url, createdBy, createdAt, updatedAt }`). `auth` output masks secrets — jwt shows `secret: { set: true }` when a `secretRef` exists, never the material.
- **Notes:** Source is deploy-time validated: bound `:param` placeholders only (no `${}` interpolation), every declared param must appear across the statement(s) and vice versa, and path-typed params must have a matching `:name` path segment. Write statements must be `INSERT`/`UPDATE`/`DELETE`/`SELECT`/`WITH` (400 `unsafe_statement` on DDL). Datasource must be postgresql or mysql. `409 path_taken` on duplicate method+path in the workspace. JWT secret material is moved to the vault (`secretRef`); the stored row only carries the ref. Writes an `endpoint.deploy` audit event.

#### `GET /api/v1/endpoints`
List deployed endpoints (cursor-paginated).
- **Auth:** viewer + `read:endpoints`
- **Path params:** none
- **Query:** `limit` (int 1..MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (optional)
- **Body:** none
- **Response:** `{ items: Endpoint[], nextCursor }`, each including the public `url`.
- **Notes:** Ordered `createdAt desc, id desc`.

#### `GET /api/v1/endpoints/:id`
Fetch one deployed endpoint.
- **Auth:** viewer + `read:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized endpoint.
- **Notes:** `404 endpoint` if not in workspace.

#### `PATCH /api/v1/endpoints/:id`
Update a deployed endpoint's config.
- **Auth:** editor + `write:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body (`patchEndpointSchema`):** all optional — `path`, `method`, `source`, `auth`, `cache`, `cors`, `environment`, `rateLimitRps` (same shapes/limits as deploy).
- **Response:** serialized endpoint.
- **Notes:** Re-validates the effective source/path. `409 path_taken` on conflict. Switching auth to non-jwt removes the vault secret; setting a new jwt secret writes it to the vault. Writes an `endpoint.update` audit event.

#### `POST /api/v1/endpoints/:id/undeploy`
Take an endpoint offline (status → `not-deployed`), stopping runtime serving.
- **Auth:** editor + `write:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized endpoint.
- **Notes:** Writes an `endpoint.undeploy` audit event.

#### `GET /api/v1/endpoints/:id/stats`
Request metrics for an endpoint over the last 24h.
- **Auth:** viewer + `read:endpoints`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ requests24h, p95Ms, cacheHitPct, errors }`.
- **Notes:** Aggregated on read from the event store (`ibrahim-metrics*`). Degrades to all-zeros (never errors) if the event store is unavailable.

### API Builder — Environments & Variables

Postman-style variables for the request builder. A variable referenced as `{{key}}` in a request URL, header, query param, body or auth field is substituted at send time. Resolution precedence (highest → lowest): **environment** (the active one) › **collection** (`variables` on the owning collection) › **global** (workspace-wide). Post-response extraction rules (`item.postResponse`) write response values back into any scope, which is how a Login request feeds `{{token}}` to later requests and the Collection Runner.

> **Frontend note:** the current UI persists environments and globals **client-side** (localStorage, `lib/api-variables.ts`) so the builder works against the mock backend today. The routes below are the backend contract to make variables workspace-shared and server-resolved; wire the store to them when implemented. Collection-scoped variables already round-trip via `PUT /api-collections/:id/variables`.

Mounted under `/api/v1`, same auth as the rest of API Builder (viewer read / editor write, `*:endpoints` scopes).

#### `GET /api/v1/api-environments`
List environments in the workspace.
- **Auth:** viewer + `read:endpoints`
- **Response:** `{ items: Environment[], nextCursor }`. Each: `{ id, workspaceId, name, values: EnvVariable[], createdAt, updatedAt }`. `EnvVariable` = `{ key, value, secret?, enabled? }` (secret values masked as `{ set: true }`).

#### `POST /api/v1/api-environments`
Create an environment.
- **Auth:** editor + `write:endpoints`
- **Body:** `name` (str 1..200), `values` (EnvVariable[] max 200, default `[]`).
- **Response:** `201` serialized environment.

#### `PATCH /api/v1/api-environments/:id`
Rename an environment and/or replace its values.
- **Auth:** editor + `write:endpoints`
- **Body:** `name` (opt 1..200), `values` (opt EnvVariable[] max 200 — wholesale replace).
- **Response:** serialized environment.

#### `DELETE /api/v1/api-environments/:id`
Delete an environment.
- **Auth:** editor + `write:endpoints`
- **Response:** `204` no content.

**Global variables** are modeled as a reserved singleton environment per workspace (or a dedicated `/api-globals` document) — same `EnvVariable[]` shape, always in scope. The "active environment" is a per-user client preference and is **not** stored server-side; the caller passes `environmentId` on `POST /api-requests/:id/send` purely for audit/cache-vary.

### API Builder — Mock Servers

User-defined endpoints that return a **canned response** (no data source) — for stubbing an API before it exists, or reproducing a fixture. A mock server groups routes; each route pins a method + path to a status, body and headers. Routes can be authored by hand or generated by importing an OpenAPI 3 / Swagger 2 document.

> **Frontend note:** the builder ([`app/api/mock/page.tsx`](app/api/mock/page.tsx)) persists mock servers **client-side** (localStorage, `lib/api-mock.ts`) and previews responses in-browser, so it works against the mock backend today. OpenAPI parsing (`parseOpenApi`) also runs client-side. The routes below are the backend contract for serving mocks over real HTTP at `/m/*`.

Mounted under `/api/v1`, same auth as the rest of API Builder (viewer read / editor write, `*:endpoints` scopes).

**`MockRoute`** = `{ id, name (≤200), method (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS), path (≤500, `:param` segments allowed), status (100..599), delayMs (0..30,000, default 0), bodyType (json|text|html|xml|raw|file), body (str ≤5,000,000 — a `data:` URL when `bodyType=file`), fileName (opt), contentType (opt — overrides the body-type default), headers (KeyValue[] max 50), enabled (bool, default true) }`.

#### `GET /api/v1/mock-servers`
List mock servers (cursor-paginated).
- **Auth:** viewer + `read:endpoints`
- **Response:** `{ items: MockServer[], nextCursor }`. Each: `{ id, workspaceId, name, baseUrl, routes: MockRoute[], createdBy, createdAt, updatedAt }`. `baseUrl` is the public serving root, `${PUBLIC_URL}/m/<slug>`.

#### `POST /api/v1/mock-servers`
Create a mock server.
- **Auth:** editor + `write:endpoints`
- **Body:** `name` (str 1..200), `routes` (MockRoute[] max 500, default `[]`).
- **Response:** `201` serialized server.

#### `PATCH /api/v1/mock-servers/:id`
Rename a mock server.
- **Auth:** editor + `write:endpoints`
- **Body:** `name` (str 1..200).
- **Response:** serialized server.

#### `DELETE /api/v1/mock-servers/:id`
Delete a mock server (and stop serving its routes).
- **Auth:** editor + `write:endpoints`
- **Response:** `204` no content.

#### `PUT /api/v1/mock-servers/:id/routes`
Full replace of a server's routes.
- **Auth:** editor + `write:endpoints`
- **Body:** `routes` (MockRoute[] max 500).
- **Response:** serialized server.
- **Notes:** `409 route_conflict` if two enabled routes share the same method + path.

#### `POST /api/v1/mock-servers/import`
Import an OpenAPI 3 / Swagger 2 document into a new mock server.
- **Auth:** editor + `write:endpoints`
- **Body (`importMockSchema`):** `format` (literal `'openapi'`), `data` (record of unknown — raw OpenAPI/Swagger JSON).
- **Response:** `201` serialized server.
- **Notes:** For each `paths.<path>.<method>` operation, picks the first `2xx` (else `default`) response, resolves an example from `example`/`examples`/`schema` (local `$ref`s into `components.schemas` / `definitions` are followed, depth-guarded), maps the content-type to a `bodyType`, and converts `{param}` → `:param`. Rejects with `400 invalid_openapi` if `paths` is missing or no operation yields a route.

### API Builder — Mock Runtime (served responses)

Mounted at ROOT (no `/api/v1` prefix), a catch-all mirroring the SQL runtime but returning static payloads:

**`{GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS} /m/*`** — the wildcard captures `/<serverSlug>/<route path>`.

**Request flow:** workspace/server resolved from the slug (or `X-Workspace-Id`) → route matched by `(method, path)` with exact match preferred over `:param` match, `HEAD` falling back to `GET` → disabled or unmatched → `404 mock_route`. On match: wait `delayMs`, then respond `status` with `Content-Type` = the route's effective content-type, the configured `headers`, and `body` (for `bodyType=file`, the `data:` URL is decoded to raw bytes with a `Content-Disposition: attachment; filename="<fileName>"`). No auth by default — mocks are public within the workspace's serving host. Each hit records a best-effort metric like the SQL runtime.

### API Builder — Runtime (user-defined endpoints)

Mounted at ROOT (no `/api/v1` prefix), as a separate root-mounted router in the same process. A single catch-all route handles all runtime traffic:

**`{GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS} /x/*`** — the wildcard captures the full endpoint path.

**Serving path pattern.** The request path is reconstructed as `/x/<wildcard>` (trailing slashes stripped). Workspace is resolved from the `X-Workspace-Id` header if present, otherwise from the host subdomain (`<slug>.<domain>`); an unresolved workspace returns `404 endpoint`. The endpoint row is then resolved by `(workspaceId, method, status='deployed')` and path matching: an exact stored-path match wins over a `:name` path-param match (`matchPath` binds `:name` segments, requiring equal segment counts). `HEAD` resolves against the `GET` endpoint. No match → `404 endpoint`.

**Request flow (per resolved endpoint):** CORS → rate limit → auth → param binding → (write execute | cache lookup → read SQL) via query-proxy (bound params) → JSON.

**Read vs write mode.** `source.mode` (default `read`) selects execution: `read` runs the single `source.query` as a `SELECT` (read-only txn, LIMIT-wrapped); `write` runs `source.statements[]` (ordered) in one read-write transaction and returns the last statement's rows. Write statements are restricted to `INSERT`/`UPDATE`/`DELETE`/`SELECT`/`WITH` (no DDL) and are never cached. Write mode primarily backs the API seeded by installed apps (see [Installed App API](#installed-app-api-generated)).

- **CORS.** Origins are honored only if configured on the endpoint (`origins` list, or `*`; with credentials, `*` reflects the origin). `OPTIONS` preflight with an `Access-Control-Request-Method` responds `204` with the configured `access-control-allow-*` headers (methods/headers fall back to the request's when unconfigured), including `max-age` and, when set, `allow-credentials`.
- **Rate limit.** Fixed 1-second window in Redis, per-endpoint, `rateLimitRps` (default 100). Exceeding it throws `429 rate_limited`. Fails open if Redis is down (availability over throttling).
- **Param binding.** Only declared `source.params` are read — from `pathParams` (`in:'path'`), query string (`in:'query'`), or the JSON request body (`in:'body'`, write endpoints). Missing/empty required params → `400 missing_param`; optional missing → `null`. Values are type-coerced (`coerceParam`/`coerceBodyParam`) then bound as SQL placeholders (`$N`/`?`), never interpolated.
- **Cache.** Only `GET`/`HEAD` and `cache.enabled` are cacheable. Cache key varies by query and path params, and by the bearer token when `varyByAuth`. Hits set `x-cache: hit` (and add `cacheHit: true`); misses set `x-cache: miss` and store the payload for `ttlSeconds` (strategy in-memory or redis).
- **Response body.** Read: `{ data: object[], rowCount, truncated, cacheHit }`. Write: `{ data: object[], rowCount, affected, cacheHit }` (`data` = last statement's rows, e.g. `RETURNING`; `affected` = its row count). `data` maps result columns to values per row.
- **Metrics.** Every request records `{ status, durationMs, cacheHit }` to the `ibrahim-metrics` event store (best-effort), feeding `GET /api/v1/endpoints/:id/stats`.

**Per-endpoint auth modes** (`endpoint-auth.ts`, `verifyEndpointAuth`; all verification failures collapse to `401`, role failures to `403`):

- **none** — no auth; the handler proceeds (returns `null` payload).
- **jwt** — requires a `Bearer` token. Verified with `jose` using `algorithm` (HS256/RS256/ES256) and optional `issuer`/`audience` checks. Key material is either a remote JWKS (`jwksUrl`, fetched through the SSRF guard and cached ~5 min per endpoint version) or a vault-stored secret via `secretRef`: HS256 uses the shared secret as an HMAC key; RS256/ES256 import a PEM public key (SPKI). Missing configured secret → `401`.
- **keycloak** — requires a `Bearer` token. Discovers the issuer from `<url>/realms/<realm>` and verifies against that realm's JWKS certs endpoint (`/protocol/openid-connect/certs`, SSRF-guarded, cached) with an `issuer` check. If `requiredRole` is set, it must appear in the token's realm roles or the `clientId`'s client roles, else `403`.

**Note:** There is no api-key or HMAC runtime auth mode — the implemented modes are `none`, `jwt`, and `keycloak`.


---

### API Catalog (PLAN_4 P1)

The normalized specification store. An uploaded/fetched document is kept twice: the untouched
source blob on the spec-version row, and a normalized projection (`endpoints`, `schemas`,
`events`) that every downstream view reads. Auth: `read`/`write` on domain `api-catalog`.

Model: **API** (one service / spec lineage) → **spec version** (one revision) → endpoints ·
schemas · events. **Revision identity is the content hash, not `info.version`**: identical bytes
resolve to the existing revision (`unchanged: true`, children untouched), and any change forks a
new revision even under the same declared version. `version` is therefore a label that may repeat
across revisions of one API. `catalog_apis.observeServiceId` is the join key for the metrics
overlay (P3, below).

Formats: OpenAPI 3.x and Swagger 2.0 (JSON or YAML). AsyncAPI / GraphQL / Protobuf / TypeSpec are
*detected* and rejected with `unsupported_format` until their parsers land.

#### `GET /api/v1/catalog/apis`
List catalog APIs (cursor-paginated).
- **Auth:** `read` · **Query:** `limit`, `cursor` · **Response:** `{ items: CatalogApi[], nextCursor }`

#### `POST /api/v1/catalog/apis`
Create an API entry with no specification yet.
- **Auth:** `write` · **Body:** `{ name, slug?, description?, kind?, observeServiceId?, tags? }`
- **Response:** `201` `CatalogApi` · `409 slug_taken`

#### `GET /api/v1/catalog/apis/:ref`
Fetch one API by slug or id, with its promoted revision inlined.
- **Auth:** `read` · **Response:** `CatalogApi & { currentVersion: SpecVersion | null }`

#### `PATCH /api/v1/catalog/apis/:id`
Update name/description/kind/tags, link the API to a monitored service, or tune the overlay join.
- **Auth:** `write`
- **Body:** `{ name?, description?, kind?, observeServiceId?, tags?, metricsBinding? }` where
  `metricsBinding` is `{ pathLabels?, methodLabels?, statusLabels? }` — scraped metric label names,
  each capped at 8 entries. Omitted or empty lists fall back to the defaults
  (`path`/`route`/`uri`/`handler`/`endpoint`, `method`/`http_method`/`verb`,
  `status`/`status_code`/`code`).

#### `DELETE /api/v1/catalog/apis/:id`
Delete the API, every revision, and all normalized children. `204`.

#### `POST /api/v1/catalog/apis/import`
Parse a specification and store it as a revision.
- **Auth:** `write`
- **Body:** `{ apiId?, name?, slug?, format?, setCurrent = true, source }` where `source` is one of
  `{ kind: "upload", filename?, content }`, `{ kind: "url", url }`,
  `{ kind: "git", provider: "github"|"gitlab", repo: "owner/name", path, ref = "main" }`
- **Response:** `201` when the API was created, else `200` —
  `{ api, version, apiCreated, unchanged, counts: { endpoints, schemas, events }, warnings }`
- **Errors:** `400 unrecognized_spec` · `400 unsupported_format` · `400 invalid_document` ·
  `400 invalid_openapi` · `400 spec_too_large` (`API_CATALOG_MAX_BYTES`, default 5 MiB) ·
  `400 fetch_failed` · `403 ssrf_blocked`
- **Notes:** `unchanged: true` means these exact bytes were already stored for this API — the
  existing revision is returned and its normalized children are left alone (only the source
  provenance is refreshed). url/git fetches go through the SSRF guard, so a loopback or
  private-range host needs an `egress_allowlist` entry.

#### `POST /api/v1/catalog/apis/:id/resync`
Re-fetch a revision from the source it was imported from.
- **Auth:** `write` · **Body:** `{ version? }` (spec version id, default `current`)
- **Response:** `{ version, unchanged, counts, warnings }` · `400 not_resyncable` for uploads

#### `GET /api/v1/catalog/apis/:ref/versions`
All revisions of an API, newest first. **Auth:** `read` · **Response:** `{ items: SpecVersion[] }`

#### `GET /api/v1/catalog/versions/:id`
One revision's metadata (never the raw blob). **Auth:** `read`

#### `GET /api/v1/catalog/versions/:id/raw`
The untouched source document, served as `application/json` or `application/yaml`. **Auth:** `read`

#### `POST /api/v1/catalog/versions/:id/promote`
Make this revision the API's current version. **Auth:** `write`

#### `DELETE /api/v1/catalog/versions/:id`
Delete a revision and its children; the current pointer falls back to another revision. `204`.

#### `GET /api/v1/catalog/apis/:ref/endpoints`
Normalized operations of one revision (cursor-paginated).
- **Auth:** `read` · **Query:** `version?` (spec version id or `current`), `limit`, `cursor`
- **Response:** `{ specVersionId, items: CatalogEndpoint[], nextCursor }` where a `CatalogEndpoint`
  carries `method`, `path` (template form, e.g. `/users/{id}`), `operationId`, `summary`,
  `description`, `tags`, `deprecated`, `parameters`, `requestBody`, `responses`, `security`, `servers`
- **Errors:** `400 no_current_version` when the API has no imported specification

#### `GET /api/v1/catalog/endpoints/:id`
One normalized operation. **Auth:** `read`

#### `GET /api/v1/catalog/apis/:ref/schemas`
Named models of one revision (cursor-paginated). Each carries `name`, `ref`, `kind`, `definition`
(with `$ref`s intact for cross-linking) and a generated `example`. **Auth:** `read`

#### `GET /api/v1/catalog/schemas/:id`
One named model. **Auth:** `read`

#### `GET /api/v1/catalog/apis/:ref/events`
Channel operations of one revision. Empty until the AsyncAPI parser lands. **Auth:** `read`

---

#### Observability overlay (PLAN_4 P3)

The join that turns catalog documentation into a live operational view. Each documented operation
resolves to one of three sources, in order:

| `source` | Meaning | `requests` | `requestRate` |
|---|---|---|---|
| `deployed` | this workspace hosts the same method+path as an `/x/*` endpoint — first-party request metrics | exact count | derived |
| `service` | the API is linked to a monitored service whose scraped metrics carry a route label | `null` | scraper's rate |
| `none` | no data source — render the docs with no overlay | `null` | `null` |

Path matching collapses every parameter syntax to one canonical form, so a documented
`/users/{id}` matches a runtime label of `/users/{id}`, `/users/:id`, or `/users/<id>`.
Unmeasured values are `null`, never `0` — "no coverage" and "measured zero" are different facts.
Event-store failure degrades to `source: "none"`; it never fails the request (NFR 7.3).

#### `GET /api/v1/catalog/apis/:ref/metrics`
Overlay for every documented operation of one revision, in a bounded number of aggregations.
- **Auth:** `read` · **Query:** `range` (`15m`|`1h`|`6h`|`24h`|`7d`, default `24h`), `version?`
- **Response:** `{ apiId, specVersionId, window: { range, from, to }, serviceId, serviceName,`
  `coverage: { deployed, service, none, total }, endpoints: EndpointOverlay[], undocumented: [{ path, samples }] }`
- **Notes:** `undocumented` lists route labels carrying traffic that no documented operation
  matches — the §19 governance signal for undocumented surface area (top 50). A single route label
  cannot distinguish `GET` from `POST` on the same path, so every documented method on that path
  receives the same `service` slice.

#### `GET /api/v1/catalog/endpoints/:id/metrics`
Summary plus a trend series for one documented operation.
- **Auth:** `read` · **Query:** `range` (default `24h`)
- **Response:** `{ endpointId, method, path, window, metrics, step, series, statusCodes }` where
  `metrics` is `{ source, requests, requestRate, errorRate, latencyMs: { p50, p95, p99 }, availability }`,
  `series` is `[{ time, value, errors, p95 }]` (`null` = gap in coverage), and `statusCodes` is
  `[{ status, count }]` (populated for `deployed`, or for `service` when a status label is scraped).


---

### Models

#### `GET /api/v1/models`
List models in the workspace (cursor-paginated).
- **Auth:** viewer + `read:models`
- **Path params:** none
- **Query:** `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor` (opaque string, optional)
- **Body:** none
- **Response:** `{ items: SerializedModel[], nextCursor: string | null }`

#### `POST /api/v1/models`
Create a model registry entry and its initial version.
- **Auth:** editor + `write:models`
- **Path params:** none
- **Query:** none
- **Body:** `slug?` (lowercase alnum+dash, optional — derived from `name` if absent), `name` (string 1–200), `description?` (≤5000), `task?` (≤200), `version` (1–100, default `"1"`), `source` (discriminated union on `kind`: `provider` = `{ provider: openai|anthropic|hf|replicate|bedrock|vertex|ollama|openai_compatible|gemini|groq|together|openrouter|deepseek|mistral|xai|cohere|azure_openai, modelId(1–500), apiKey?(1–10000), baseUrl?(http(s) URL, ≤1000, trailing slash trimmed) }` | `upload` = `{ uploadRef matching ^model-uploads/ }` | `path` = `{ path(1–2000) }`), `inputs` (array of field `{ name(identifier), type(string|number|boolean|json|image|audio|video|file, default string), required(bool default false), description?(≤2000) }`, ≤100, unique names, default `[]`), `outputs` (same field shape, default `[]`), `rateLimitRps` (int 1–10000, default 100), `registry?` (PLAN_8 P5 metadata: `stage` (development|validation|staging|production|archived), `framework` (onnx|pytorch|tensorflow|sklearn|xgboost|lightgbm|custom_python|hosted_provider), `runtime?`, `containerImage?`, `dependencies?` (≤500 strings), `git?` `{ connectionId?, repo?, ref?, commitSha?, path? }`, `lineage?` `{ datasetVersionId?, featureSetId?, experimentRunId?, trainingJobId?, workflowRunId? }`, `metrics?` (record of number|string), `governance?` `{ owner?, approvalRequired?, riskLevel(low|medium|high)?, securityStatus(not_scanned|passed|warning|failed)?, deploymentPolicy(manual_approval|allow_staging|allow_production)? }` — all fields optional)
- **Response:** `201` SerializedModel
- **Notes:** provider `apiKey` is written to the vault (`vault.put(ws,'model',id,VAULT_CRED_KEY,...)`), never persisted in the source jsonb; slug collision → `409 slug_taken`. A provider `baseUrl` is validated at write time: it must resolve, must be http(s), and must not land in link-local space (169.254.0.0/16, fe80::/10, fd00:ec2::/32 — cloud metadata) → `403 ssrf_blocked`. Ordinary private/LAN addresses are allowed on purpose, since a self-hosted Ollama / vLLM host lives there; providers with no platform default and no `baseUrl` → `400 missing_base_url`.

#### `GET /api/v1/models/:id`
Fetch a single model by id.
- **Auth:** viewer + `read:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** none
- **Response:** SerializedModel

#### `PATCH /api/v1/models/:id`
Partially update a model.
- **Auth:** editor + `write:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** `name?` (1–200), `description?` (≤5000, nullable), `task?` (≤200, nullable), `source?` (same source union as create), `inputs?`, `outputs?` (field arrays), `rateLimitRps?` (int 1–10000), `registry?` (same metadata object; `null` clears it — a supplied object replaces the stored one wholesale, there is no deep merge)
- **Response:** SerializedModel
- **Notes:** a provider `source.apiKey` is stored in vault; switching source to a non-provider kind removes the vault cred (`vault.remove('model',id,VAULT_CRED_KEY)`).

#### `DELETE /api/v1/models/:id`
Delete a model, its versions, and all vault creds.
- **Auth:** editor + `write:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** none
- **Response:** `204` (empty)
- **Notes:** cascades delete of `modelVersions` rows and `vault.removeAll('model', id)`.

#### `POST /api/v1/models/uploads`
Upload a model artifact file, returning a reference usable as an `upload` source.
- **Auth:** editor + `write:models`
- **Path params:** none
- **Query:** none
- **Body:** multipart file part (single file; type checked by `checkUploadType`; capped at `MODEL_UPLOAD_MAX_BYTES`)
- **Response:** `201` `{ uploadRef, filename, sizeBytes }`
- **Notes:** presigned/object-store upload via `uploadModelFile`; oversized part → `400 file_too_large`, non-multipart → `400 invalid_body`, missing part → `400 missing_file`.

#### `POST /api/v1/models/:id/versions`
Create a new version; it becomes the model's current version/source.
- **Auth:** editor + `write:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** `version` (string 1–100), `source` (same source union as create), `registry?` (same metadata object — omitted means the new version inherits the model's current metadata)
- **Response:** `201` SerializedModel (updated current pointer)
- **Notes:** provider `apiKey` written to vault; duplicate version → `409 version_exists`.

#### `GET /api/v1/models/:id/versions`
List all versions of a model (newest first).
- **Auth:** viewer + `read:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** none
- **Response:** `{ items: [{ id, version, source, registry, createdAt }] }`
- **Notes:** `source` is serialized like everywhere else — a provider credential shows as `apiKey: { set: true }`, never the vault ref.

#### `POST /api/v1/models/:id/enable-api`
Enable the prediction API for the model (loop-generated, `enabled=true`).
- **Auth:** editor + `write:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** none
- **Response:** SerializedModel (with `apiEnabled: true`)

#### `POST /api/v1/models/:id/disable-api`
Disable the prediction API for the model (loop-generated, `enabled=false`).
- **Auth:** editor + `write:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** none
- **Response:** SerializedModel (with `apiEnabled: false`)

#### `GET /api/v1/models/:id/stats`
Return 24h prediction metrics aggregated from the event store.
- **Auth:** viewer + `read:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** none
- **Response:** `{ predictions24h: number, p95LatencyMs: number, errorRate: number }`
- **Notes:** event store outage degrades gracefully to all-zeros rather than erroring.

#### `GET /api/v1/models/:id/monitor`
Whether this model has an Observe service watching its call traffic.
- **Auth:** viewer + `read:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** none
- **Response:** `{ monitored: boolean, serviceId: string | null }`

#### `POST /api/v1/models/:id/monitor`
Create that service — a `monitored_services` row on the `model` scrape driver.
- **Auth:** editor + `write:models`
- **Path params:** `id` (model uuid)
- **Query:** none
- **Body:** `name?`, `team?`, `intervalSeconds?` (15–3600, default 60), `slo?` (`{ p95LatencyMs, errorRatePct, uptimePct }`)
- **Response:** `201 { serviceId, created: true }`, or `200 { serviceId, created: false }` when one already exists
- **Notes:** collects nothing new — the driver aggregates the `model.predict` and `assistant.message` documents the predict route and the assistant already write, into the reserved `requests`/`errors`/`latency` keys. From then on the model is an ordinary Observe service: SLO status, uptime, error budget, panels, alert rules and the assistant's `getServiceMetrics` all work over it. Idempotent, so the UI's "Monitor" button is safe to press twice.

#### `GET /api/v1/models/providers`
List the model source provider catalog (static per deployment).
- **Auth:** viewer + `read:models`
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ items: [{ kind, label, api, auth: "required"|"optional"|"none", defaultBaseUrl, baseUrlRequired, baseUrlEditable, selfHosted, canListModels, modelIdPlaceholder, docsUrl, note? }] }`
- **Notes:** `defaultBaseUrl` reflects the running config (`OLLAMA_API_BASE`, `OPENAI_API_BASE`, …), so an air-gapped install advertises its own endpoints. `openai_compatible` and `azure_openai` have no default → `baseUrlRequired: true`.

#### `POST /api/v1/models/providers/test`
Probe a provider endpoint with credentials that are not saved yet — lists the endpoint's models. No prediction is run and no tokens are spent.
- **Auth:** editor + `write:models`
- **Path params:** none
- **Query:** none
- **Body:** `provider` (provider enum), `baseUrl?` (http(s) URL), `apiKey?` (1–10000), `modelId?` (≤500)
- **Response:** `{ provider, baseUrl, status: "ok"|"error"|"unsupported", latencyMs, models: string[], modelIdFound?, error?: { code, message } }`
- **Notes:** upstream failures (unreachable host, bad key, 4xx) come back as `status: "error"` with the reason rather than a 5xx. Providers that cannot enumerate models (`hf`, `replicate`, `bedrock`, `vertex`) return `status: "unsupported"`. A provider with no resolvable endpoint → `400 missing_base_url`.

#### `POST /api/v1/models/:id/test`
Same probe for a registered model, using its stored endpoint and vaulted credential.
- **Auth:** viewer + `read:models`
- **Path params:** `id` (model slug or uuid)
- **Query:** none
- **Body:** none
- **Response:** same shape as `/models/providers/test`; `modelIdFound` reports whether the model's own `modelId` is served by the endpoint
- **Notes:** non-provider sources → `409 not_a_provider_model`.

#### `POST /api/v1/models/:id/predict`
Run a prediction against the model's provider (provider-proxied runtime).
- **Auth:** viewer + `predict:models`
- **Path params:** `id` (model slug per frontend convention; uuid also accepted)
- **Query:** none
- **Body:** prediction inputs — either JSON matching the model's `inputs` schema, or multipart (file parts → Buffers for binary fields, value parts → strings, coerced). Validated by `validateInputs`.
- **Response:** `{ outputs, model: "<slug>@<version>", latency_ms }`
- **Notes:** requires `apiEnabled`, `status === 'ready'`, and `source.kind === 'provider'` (else `409 api_disabled` / `model_not_ready`); per-model redis rate limit (`rateLimitRps`, fail-open) → `429 rate_limited`; provider apiKey read from vault via `source.credRef`; metrics recorded to `ibrahim-metrics` with periodic PII input sampling; the driver calls `source.baseUrl` when set, otherwise the provider default from config, so a self-hosted Ollama / vLLM / gateway model serves through the same route.

---

### Pages

Notion-like nested pages built on per-block rows (plan 18). Scopes: `read:pages`
(covered by `read:*`) and `write:pages`. Roles: viewer to read, editor to write,
admin for permanent deletion.

Shared shapes:

```ts
PageSummary = { id, workspaceId, parentId, position, title, icon, cover, properties,
                version, blockCount, archivedAt, createdBy, lastEditedBy, createdAt, updatedAt }
PageDetail  = PageSummary & { doc?: DocBlock[], breadcrumb: { id, title, icon }[] }
DocBlock    = { id, type, props, content, children: DocBlock[] }
BlockRow    = { id, parentId, type, props, content, position }
```

`icon` is `{kind:'emoji',value}` or `{kind:'image',attachmentId,url}`; `cover` is
`{attachmentId,url,offsetY}`. `position` is a fractional index (base-52,
`[0-9A-Za-z]{1,64}`) that sorts bytewise.

#### `GET /api/v1/pages`
- **Query:** `limit`, `cursor`, `parentId`, `scope` (`all` | `root`), `archived`
- **Response:** `{ items: PageSummary[], nextCursor }`

#### `GET /api/v1/pages/tree`
- **Query:** `rootId`, `depth` (1-50, default 50), `archived`
- **Response:** `{ items: PageNode[], truncated }` where `PageNode = PageSummary & { children, hasChildren }`
- **Notes:** not cursor-paginated (a sidebar renders the whole tree); capped at 2000 nodes, past which `truncated: true` and the client lazily expands with `?rootId=`. Orphans surface at root rather than vanishing.

#### `GET /api/v1/pages/search`
- **Query:** `q` (1-200), `limit` (≤ 50), `parentId`, `includeArchived`
- **Response:** `{ items: PageSearchHit[], nextCursor: null }`, `PageSearchHit = { id, title, icon, parentId, snippet, score, updatedAt }`
- **Notes:** Postgres `search_tsv` (generated column, `simple` config — no stemming). A single bare token becomes a prefix match (`roa:*`); anything else uses `websearch_to_tsquery`. `snippet` contains `<mark>` delimiters and no other markup — render by splitting on the markers, never with `innerHTML`. `nextCursor` is always `null`: rank ordering cannot be expressed by the `(createdAt, id)` keyset cursor.

#### `POST /api/v1/pages`
- **Body:** `{ title?, icon?, cover?, parentId?, beforeId?, afterId? }`
- **Response:** `201` `PageDetail` (empty `doc`, `version: 1`)
- **Errors:** `409 page_max_depth` (50)

#### `GET /api/v1/pages/:id`
- **Query:** `includeDoc` (default `1`)
- **Response:** `PageDetail`
- **Notes:** serves the cached `doc` iff `docVersion === version`, otherwise re-materializes from the block rows and self-heals off the hot path. Archived pages are readable (the trash view needs them).

#### `PATCH /api/v1/pages/:id`
- **Body:** at least one of `{ title, icon, cover, properties }`
- **Response:** `PageSummary` (bumps `version`, publishes `page.meta`)

#### `POST /api/v1/pages/:id/move`
- **Body:** `{ parentId: string|null, beforeId?, afterId? }`
- **Errors:** `409 page_cycle` (into itself or a descendant), `409 page_max_depth`
- **Notes:** the server computes the fractional key from the anchors, so clients never reason about sibling keys for pages.

#### `POST /api/v1/pages/:id/duplicate`
- **Body:** `{ parentId?, includeChildren? }` → `201 PageSummary`
- **Notes:** blocks are copied with **fresh** ids (block ids are globally unique).

#### `DELETE /api/v1/pages/:id`
- **Query:** `permanent=1` (admin+)
- **Response:** `204`
- **Notes:** default archives the page and every descendant. `permanent=1` also destroys blocks, version history and S3 objects.

#### `POST /api/v1/pages/:id/restore`
Un-archives the page and its descendants → `PageSummary`.

#### `GET /api/v1/pages/:id/blocks`
- **Response:** `{ version, items: BlockRow[] }` — **flat**, ordered `(parentId, position)`
- **Notes:** flat rather than nested on purpose: the client seeds its autosave diff snapshot from exactly the persisted shape, and re-flattening would risk a mismatch on every save.

#### `PATCH /api/v1/pages/:id/blocks`
- **Body:** `{ baseVersion: number|null, force?: boolean, clientId: string, ops: { upserts, moves, deletes } }`
  - `upserts[]` — `{ id, parentId, type, props, content, position }` (full row; `children` is never accepted — nesting lives in `parentId`)
  - `moves[]` — `{ id, parentId, position }`
  - `deletes[]` — block ids; descendants cascade
- **Response:** `{ version, rebalanced: [{ id, position }], serverTime }`
- **Errors:** `409 stale_page_version` (`details.currentVersion`), `409 block_owned_by_other_page` (`details.blockId/pageId`), `409 page_too_large` (`details.blockCount/max`)
- **Notes:** one transaction with `SELECT … FOR UPDATE` on the page row, so concurrent batches serialize. Per block it is last-write-wins; per page a monotonic `version`. On `stale_page_version` the client must refetch the rows, **re-diff its editor state against them**, and resend. Clients **must** apply `rebalanced` positions to their local snapshot — otherwise the next key they mint is based on one the server has already rewritten. Supports `Idempotency-Key`; use a client-unique monotonic key (`<clientId>:<pageId>:<seq>`), never `<pageId>:<baseVersion>`.

#### `GET /api/v1/pages/:id/versions`
Cursor-paginated snapshot list (no `doc`).

#### `GET /api/v1/pages/:id/versions/:versionId`
Full snapshot including `doc` and `plainText`.

#### `POST /api/v1/pages/:id/versions`
- **Body:** `{ label? }` → `201`, `kind: 'manual'`
- **Notes:** always inserts, bypassing the coalescing policy. Auto snapshots are written by the block batch on the first save, on every author switch, or once `PAGE_SNAPSHOT_INTERVAL_MS` (10 min) has elapsed; retention keeps all manual/restore plus the newest `PAGE_VERSION_KEEP` (50) autos.

#### `POST /api/v1/pages/:id/versions/:versionId/restore`
- **Response:** `PageDetail`
- **Notes:** writes a `kind:'restore'` snapshot of the pre-restore state first, then re-inserts blocks with their **original ids** and fresh positions.

#### `POST /api/v1/pages/:id/attachments`
- **Body:** multipart, one file part
- **Response:** `201 { id, pageId, blockId, filename, contentType, sizeBytes, kind, url, createdBy, createdAt }`
- **Errors:** `400 unsupported_file_type`, `400 file_too_large` (`PAGE_UPLOAD_MAX_BYTES`, 25 MB), `503 s3_not_configured`

#### `GET /api/v1/pages/:id/attachments`
Cursor-paginated attachment list.

#### `GET /api/v1/attachments/:id/download`
- **Query:** `t` (HMAC token), `disposition` (`inline` | `attachment`)
- **Response:** `302` to a 15-minute signed S3 URL
- **Notes:** authenticates by session **or** by `?t=`. The token is required in practice: the session cookie is `sameSite: 'lax'`, so a cross-origin `<img src>` never carries it. **Persist this URL in block props, never a raw signed S3 URL** — the document outlives the signature. SVG is always served `Content-Disposition: attachment` (inline SVG from the API origin is stored XSS).

#### `DELETE /api/v1/attachments/:id`
`204`; removes the row and the S3 object.

#### `POST /api/v1/pages/:id/presence` · `GET /api/v1/pages/:id/presence`
Heartbeat (`{ name? }`, send every ~20 s) and roster (`{ items: [{ userId, name, at }] }`). Backed by a Redis hash with a 300 s TTL; entries older than 45 s are dropped on read.

#### Realtime channels
- `page:<pageId>` — events `page.blocks` (`{version, clientId, changed, deleted}`), `page.meta`, `page.restored`, `page.presence`
- `page-tree:<workspaceId>` — event `tree.changed` (`{action, pageId, parentId}`)

Skip frames whose `clientId` matches your own to suppress echoes. Publishes are
best-effort — a dropped frame costs a viewer one refetch and never fails a save.

---

### State Machines

#### `GET /api/v1/state-machines`
List state machines in the workspace (cursor-paginated).
- **Auth:** viewer + `read:state-machines`
- **Path params:** none
- **Query:** `status?` (`active`|`paused`), `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor?` (opaque string)
- **Body:** none
- **Response:** `{ items: SerializedMachine[], nextCursor: string | null }` (each machine includes a computed `webhookUrl`)

#### `POST /api/v1/state-machines`
Create a state machine definition.
- **Auth:** editor + `write:state-machines`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–120), `description` (≤2000, default `""`), `definition` (`{ states[], transitions[] }`; states = `{ id(1–120), label(≤255, default ""), kind(initial|normal|final, default normal), description(≤2000, default ""), entryActions[≤10] }`, ≤200; transitions = `{ id(1–120), from, to, event(1–255), conditionLogic(AND|OR, default AND), conditions[≤20 of { field(1–512), operator(==|!=|>|>=|<|<=|contains|exists), value? }], actions[≤10] }`, ≤500; each action = discriminated union on `type`: `sql { sourceId(uuid), query(1–20000) }` | `webhook { method(GET|POST|PUT|PATCH|DELETE, default POST), url(≤2048), body(≤20000, default "") }` | `workflow { workflowId(uuid) }`; default `{ states:[], transitions:[] }`), `layout` (record, nullable, default null), `status` (active|paused, default active), `autoCreateInstances` (bool, default false)
- **Response:** `201` SerializedMachine
- **Notes:** a webhook token is generated; only its sha256 hash is stored, and the raw token appears in the returned `webhookUrl`.

#### `GET /api/v1/state-machines/:id`
Fetch a single state machine by id.
- **Auth:** viewer + `read:state-machines`
- **Path params:** `id` (machine uuid)
- **Query:** none
- **Body:** none
- **Response:** SerializedMachine

#### `PATCH /api/v1/state-machines/:id`
Partially update a state machine.
- **Auth:** editor + `write:state-machines`
- **Path params:** `id` (machine uuid)
- **Query:** none
- **Body:** partial of the create body (all fields optional): `name?`, `description?`, `definition?`, `layout?`, `status?`, `autoCreateInstances?`
- **Response:** SerializedMachine
- **Notes:** renaming re-derives a unique slug; empty patch returns the existing machine unchanged.

#### `DELETE /api/v1/state-machines/:id`
Delete a machine along with its history and instances.
- **Auth:** editor + `write:state-machines`
- **Path params:** `id` (machine uuid)
- **Query:** none
- **Body:** none
- **Response:** `204` (empty)
- **Notes:** cascades delete of `machineHistory` and `machineInstances`.

#### `POST /api/v1/state-machines/:id/validate`
Run structural + referential validation on the machine's definition.
- **Auth:** viewer + `read:state-machines` (note: read guard, not write)
- **Path params:** `id` (machine uuid)
- **Query:** none
- **Body:** none
- **Response:** `{ ok: boolean, errors: string[] }`

#### `POST /api/v1/state-machines/:id/instances`
Create a new instance of a machine.
- **Auth:** editor + `write:state-machines`
- **Path params:** `id` (machine uuid)
- **Query:** none
- **Body:** `businessKey` (string 1–255), `context` (record, default `{}`)
- **Response:** `201` SerializedInstance

#### `GET /api/v1/state-machines/:id/instances`
List instances of a machine (cursor-paginated, filterable).
- **Auth:** viewer + `read:state-machines`
- **Path params:** `id` (machine uuid)
- **Query:** `state?` (≤120), `status?` (`running`|`completed`|`failed`), `limit` (int 1–MAX_LIMIT, default DEFAULT_LIMIT), `cursor?`
- **Body:** none
- **Response:** `{ items: SerializedInstance[], nextCursor: string | null }`

#### `GET /api/v1/instances/:id`
Fetch a single instance with its full transition history.
- **Auth:** viewer + `read:state-machines`
- **Path params:** `id` (instance uuid)
- **Query:** none
- **Body:** none
- **Response:** SerializedInstance plus `history: [{ id, kind, from, to, event, at, payload, transitionId, conditionsEvaluated, actionsRun: [{ index, action, result }] }]`

#### `POST /api/v1/instances/:id/events`
Deliver an event to an instance, possibly triggering a transition.
- **Auth:** editor + `write:state-machines`
- **Path params:** `id` (instance uuid)
- **Query:** none
- **Body:** `event` (string 1–255), `payload` (record, default `{}`)
- **Response:** `{ transitioned, from, to, historyId, instance: SerializedInstance }`

#### `POST /api/v1/hooks/state-machines/:machineToken`
External event ingress via webhook token (no session — token-authenticated, rate-limited).
- **Auth:** none (no session/role/scope); authenticated by the raw `machineToken` in the path, looked up by sha256 hash. Rate-limited to 240 requests/minute keyed by token.
- **Path params:** `machineToken` (raw webhook token)
- **Query:** none
- **Body:** `event` (string 1–255), `payload` (record, default `{}`), `businessKey` (string 1–255)
- **Response:** `{ transitioned, from, to, instanceId, currentState }`
- **Notes:** paused machine → `409 machine_paused`; unknown instance is auto-created only if `autoCreateInstances` is set, otherwise `404`.


---

### Apps (Marketplace)

Base path `/api/v1`. Auth via session cookie `ibrahim_sid` or `Bearer ibr_...` plus `X-Workspace-Id` header. Mutating requests accept `Idempotency-Key`. Guard sets: `read` = `requireRole('viewer')` + `requireScope('read:apps')`, `write` = `requireRole('editor')` + `requireScope('write:apps')`, `admin` = `requireRole('admin')` + `requireScope('write:apps')`.

#### `GET /api/v1/apps/catalog`
List the server-owned, versioned marketplace catalog.
- **Auth:** viewer + `read:apps`
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ apps: [{ id, name, description, category, version, tables, endpoints }] }` — `endpoints` is the list of API routes the app seeds on install: `[{ method, path, summary, mode, params }]` (`path` is relative to the app, e.g. `accounts/:id`; `mode` is `read`|`write`).

#### `GET /api/v1/apps/catalog/:appId/ddl`
Preview the DDL statements for a catalog app in a target dialect/schema.
- **Auth:** viewer + `read:apps`
- **Path params:** `appId` — catalog app id
- **Query:** `dialect` enum `postgresql`|`mysql` (default `postgresql`); `schema` optional SQL identifier (max 63, defaults to appId with `-`→`_`)
- **Body:** none
- **Response:** `{ appId, dialect, schema, statements[], sql }`
- **Notes:** 404 `app` if appId is unknown.

#### `POST /api/v1/apps/install`
Install a catalog app into a schema on a workspace data source (async job).
- **Auth:** editor + `write:apps`
- **Path params:** none
- **Query:** none
- **Body:** `appId` string (min 1); `dataSourceId` uuid; `schemaName` SQL identifier (1–63 chars, not a reserved schema)
- **Response:** `202` `{ installId, jobId|null, id, appId, appVersion, dataSourceId, dataSourceName, schemaName, status, error, installedAt, createdAt }`
- **Notes:** 404 if app unknown; 400 if source type is not postgresql/mysql; 409 `install_conflict` if the schema already has an app installed. Audit-logged.
- **Generated API:** on success the installer both (a) creates the schema + tables (DDL) and (b) seeds the app's `deployed_endpoints` — the app's CRUD + business-logic API served at `/x/<schemaName>/...` (see [API Builder — Runtime](#api-builder--runtime-user-defined-endpoints) and [Installed App API](#installed-app-api-generated) below). Seeded endpoints are tagged with the install id, auth `none`, and are removed on uninstall / re-seeded on upgrade. If endpoint seeding fails the install goes `failed` (`endpoint seeding failed: ...`).

#### `GET /api/v1/apps/installs`
List app installs in the workspace (cursor-paginated).
- **Auth:** viewer + `read:apps`
- **Path params:** none
- **Query:** `limit` int 1–100 (default 50); `cursor` opaque string; `status` enum `installing`|`installed`|`failed`|`removed`
- **Body:** none
- **Response:** `{ items: [serialized install], nextCursor }`

#### `GET /api/v1/apps/installs/:id`
Fetch a single app install.
- **Auth:** viewer + `read:apps`
- **Path params:** `id` — install id
- **Query:** none
- **Body:** none
- **Response:** serialized install `{ id, appId, appVersion, dataSourceId, dataSourceName, schemaName, status, error, installedAt, createdAt }`

#### `DELETE /api/v1/apps/installs/:id`
Uninstall an app, optionally dropping its schema.
- **Auth:** admin + `write:apps`
- **Path params:** `id` — install id
- **Query:** none
- **Body:** `dropSchema` boolean (default false)
- **Response:** `200` `{ id, status: "removed", dropSchema }`
- **Notes:** 409 `install_active` if still installing; 409 `already_removed` if already removed; 400 `drop_failed` if `DROP SCHEMA` fails. Always removes the seeded `/x/<schema>/...` endpoints (regardless of `dropSchema`). Audit-logged.

#### `POST /api/v1/apps/installs/:id/upgrade`
Apply additive migrations to bring an install to the catalog's current version.
- **Auth:** editor + `write:apps`
- **Path params:** `id` — install id
- **Query:** none
- **Body:** none
- **Response:** `{ upgraded, fromVersion, toVersion, additions[], applied? }` — `upgraded:false` with empty additions when already current.
- **Notes:** 409 `not_installed` unless status is `installed`; 400 `destructive_upgrade` (with offending changes) if the diff is not purely additive. On upgrade the seeded endpoints are torn down and re-seeded from the new catalog version. Audit-logged.

#### Installed App API (generated)

On install, every app in the catalog seeds a set of live endpoints served by the [API Builder runtime](#api-builder--runtime-user-defined-endpoints) at **`/x/<schemaName>/<path>`** (workspace resolved via `X-Workspace-Id` header or host subdomain; seeded auth is `none`). These are ordinary `deployed_endpoints` rows tagged with the install id, so they also appear in `GET /api/v1/endpoints`.

- **Read endpoints** (`mode: read`) run a single `SELECT` (read-only txn, LIMIT-wrapped) → `{ data, rowCount, truncated, cacheHit }`.
- **Write endpoints** (`mode: write`) run ordered statements in one transaction and return the last statement's rows → `{ data, rowCount, affected, cacheHit }`. Params come from the JSON body (`in: body`), path (`in: path`), or query string. On PostgreSQL the created/updated row is echoed via `RETURNING *`; MySQL strips `RETURNING` (row not echoed, `affected` still set).

The exact routes per app are in `GET /api/v1/apps/catalog` (`endpoints[]`). Example — **Core Banking** (schema `core_banking`):

| Method | Path | Mode | Purpose |
|--------|------|------|---------|
| GET | `/x/core_banking/customers` | read | List customers |
| GET | `/x/core_banking/customers/:id` | read | Get a customer |
| POST | `/x/core_banking/customers` | write | Create a customer — body `{ full_name, email }` |
| GET | `/x/core_banking/accounts` | read | List accounts |
| GET | `/x/core_banking/accounts/:id` | read | Get an account |
| POST | `/x/core_banking/accounts` | write | Open an account — body `{ customer_id, account_number, currency? }` |
| GET | `/x/core_banking/accounts/:id/transactions` | read | An account's transactions |
| POST | `/x/core_banking/transactions` | write | Post a transaction **and** move the ledger balance atomically — body `{ account_id, amount, direction: "credit"\|"debit", description? }` |

Example — post a credit:
```
POST /x/core_banking/transactions
X-Workspace-Id: <wsId>
Content-Type: application/json

{ "account_id": "<uuid>", "amount": 100, "direction": "credit", "description": "opening deposit" }
→ 200 { "data": [{ "id": "...", "account_id": "...", "amount": "100.00", "direction": "credit", ... }], "rowCount": 1, "affected": 1, "cacheHit": false }
```
The matching `UPDATE accounts SET balance = ...` and `INSERT INTO transactions ...` run in the same transaction — a failure in either rolls back both. (The example is illustrative: the legacy template apps — Core Banking, CRM, Inventory, HR & Payroll, E-commerce, Helpdesk — are no longer in the catalog, and their ids answer `404`. `apache-fineract` is the one schema app shipped.)

### Container stacks

Software somebody else wrote — Debezium + Kafka, PostgreSQL, Redis — installed from **one catalog onto one of two targets**. The catalog is code (`modules/apps/stacks.ts`); only installs are rows (`app_stack_installs`, migration `0077`).

| Target | What it is | When |
|---|---|---|
| `kubernetes` | Objects on a registered cluster, in a namespace of their own. **The production path, and where the catalog grows.** | The cluster restarts a failed pod, moves it when a node dies, and rolls upgrades. |
| `docker` | A compose bundle on a fleet node that has Docker and nothing else. **The starter path** — frozen at the entries below, with no promise of availability. | One server, no cluster. |

Every stack lists `targets` in the order to offer them: `["kubernetes", "docker"]`.

| `stackId` | On Kubernetes | On Docker |
|---|---|---|
| `debezium` | Strimzi-run KRaft Kafka (1–9 brokers) + Debezium Kafka Connect `Deployment` | Kafka Connect + one KRaft broker (+ optional Kafka UI) |
| `debezium-server` | Debezium Server `StatefulSet` (one replica) + config `Secret` + offsets volume. **No Kafka, no operator.** | One container + offsets volume |
| `kafka` | Strimzi-run KRaft Kafka (1–9 brokers) | One KRaft broker (+ optional Kafka UI) |
| `postgres` | One-instance `StatefulSet` + `Secret` + `Service` | One container, generated password |
| `redis` | One-instance `StatefulSet` + `Secret` + `Service` | One container, generated password, AOF |

**Options are per stack AND per target.** `GET /apps/stacks` returns `options: [{ key, label, type, default, help, min, max, targets }]` (`type` ∈ `port | tag | boolean | host | name | int | optional-name`). A key that belongs to the other target is **refused**, not ignored — a published host port means nothing on a cluster (`400`). Kubernetes asks `brokers`, `storageGi`, `storageClass`; Docker asks ports, `expose`, `advertisedHost`, `withUi`.

**Operator-written files.** A stack may list `files: [{ key, label, help, template }]` — configuration too wide for typed options. `debezium-server` has one, `config` (its `application.properties`): which database it reads and which sink it writes to (Redis Streams, HTTP, Kinesis, Pub/Sub, NATS, Pulsar…). The filled file is sent in the deploy body's `files` and goes **to the target and nowhere else** — it is not stored on the install, not written to the audit trail, and not returned by any read. It travels base64-encoded (a `Secret` on Kubernetes, a `440` file owned by the image's user on Docker), so nothing in it can alter the install script or the manifest. `400 stack_file_required` when missing, `stack_file_unfilled` while it still contains `CHANGE_ME`, `stack_file_too_large` past 64 KB, `stack_file_unknown` for a key the stack does not name. To change it later: remove the install keeping its data and install again — the position survives on the volume.

**Generated passwords are returned once**, in the deploy response's `secrets`, and are not stored by the platform. They live in the stack's `.env` (Docker) or in a `Secret` in its namespace (Kubernetes).

**On Kubernetes**

- There is no second installer. An operator is a Helm release written by the §9 Helm engine; the stack's objects are a manifest written by the §4 apply engine — so preview, Kubernetes role bindings, the admin gate on permission-changing kinds and `k8s_operations` all apply.
- Each install owns a **namespace named like the install** (`<stackId>-<6 hex>`).
- The Kafka stacks need the **Strimzi operator** (chart `strimzi-kafka-operator` `1.2.0`, namespace `strimzi`, `watchAnyNamespace: true`). It is installed once per cluster if absent — **admin only**, since it writes ClusterRoles — shared by every stack, and **never removed** with one. Its chart repository is registered in the workspace on first use.
- Replication follows `brokers`: factor `min(brokers, 3)`, `min.insync.replicas` one less. Three brokers need three schedulable nodes.
- The cluster needs a default `StorageClass`, or `storageClass` named.
- **Nothing is exposed outside the cluster.** `endpoints[].url` is the in-cluster address (`<service>.<namespace>.svc:<port>`).
- `postgres` and `redis` are a single instance on one volume: rescheduled if a node dies, but not replicated and not backed up.

**On Docker**

- Every host-side action is one `run-script` through the Fleet Agent: the node's command allowlist, the workspace kill-switch and dual control (`approvedBy`) apply. The node needs Docker Engine with the compose plugin, `run-script` in its policy, and an agent started with `IBRAHIM_ALLOW_SCRIPT=1`.
- **Nothing is published by default.** Every port binds to `127.0.0.1` unless `expose` is `true`, which returns a warning naming what is now open — Kafka, Kafka Connect and their UI have no authentication.
- Each install gets its own directory and compose project: `/opt/ibrahim/stacks/<stackId>-<6 hex>`.

#### `GET /api/v1/apps/stacks`
- **Auth:** viewer + `read:apps`
- **Response:** `{ stacks: [{ id, name, description, category, tags, homepageUrl, docsUrl, minMemoryMb, targets, options, secrets, files, endpoints, nextSteps, kubernetes: { operator: { title, chart, version, namespace } | null, nextSteps } | null }] }`

#### `GET /api/v1/apps/stacks/:stackId/manual`
The same files the automated install writes, for copy-paste. `target` (`docker` default, or `kubernetes`) and the stack's options ride the query string (`?target=kubernetes&brokers=3`).
- **Auth:** viewer + `read:apps`
- **Response:** `{ stack, installDir, files: [{ path, content, mode }], commands[], endpoints, requirements[], warnings[], nextSteps[] }` — Docker: `docker-compose.yml` + `.env`; Kubernetes: `stack.yaml`, with the operator's `helm install` among the commands when one is needed.

#### `POST /api/v1/apps/stacks/:stackId/deploy`
Install on a target. Returns before the images are pulled — poll `/refresh`.
- **Auth:** editor + `write:apps`, plus `write:k8s` for a cluster or `write:infra` for a node
- **Body:** `{ clusterId | nodeId, options?, files?, publicHost?, approvedBy? }` — **exactly one** of `clusterId` and `nodeId` (`400` otherwise). `files` is `{ <key>: <content> }` and required when the stack lists any. `publicHost` and `approvedBy` are Docker-only.
- **Response:** `202 { install, commandId, secrets: { ENV_NAME: value }, warnings[], nextSteps[] }` — `commandId` is `null` on a cluster.
- **Notes (Kubernetes):** `403` when the operator is missing and the caller is not an admin, or lacks a role binding for `apply`; `409 stack_operator_failed` / `stack_install_failed` with the failing object named. CRDs installed a moment earlier are waited for (up to 30 s).
- **Notes (Docker):** `409 node_not_enrolled` / `node_offline` / `run_script_not_allowed` / `approval_required` / `stack_install_failed`. With `expose: true` and `advertisedHost` left at `localhost`, the Kafka stacks advertise `publicHost`, else the node's ssh host.

#### `GET /api/v1/apps/stacks/installs` · `GET /api/v1/apps/stacks/installs/:id`
- **Auth:** viewer + `read:apps`
- **Response:** `{ items: [install] }` / `install` — `{ id, stackId, stackName, target, nodeId, clusterId, namespace, name, options, host, status, services, error, endpoints, checkedAt, createdAt }`. `status` ∈ `installing | running | degraded | failed` is the **last recorded** reading, not a live one.

#### `POST /api/v1/apps/stacks/installs/:id/refresh`
Read what is running and store the answer: the pods in the stack's namespace (Kubernetes), or `docker compose ps` through the agent (Docker).
- **Auth:** editor + `write:apps`, plus `read:k8s` or `write:infra`
- **Body:** `{ approvedBy? }` (Docker only)
- **Response:** `install`. On Kubernetes a stack is `running` only once **every pod it ends with** exists and is ready — an operator creates them one after another. A target that could not be asked leaves `status` unchanged and sets `error`.

#### `DELETE /api/v1/apps/stacks/installs/:id`
- **Auth:** admin + `write:apps`, plus `write:k8s` or `write:infra`
- **Body:** `{ removeVolumes?: false, forget?: false, approvedBy? }`
- **Response:** `{ removed: true, commandId }`
- **Notes:** The data is **kept** unless `removeVolumes: true`. Kubernetes: kept = the stack's objects are deleted and its `PersistentVolumeClaim`s stay in the namespace; erased = the namespace is deleted. Docker: `docker compose down`, with `--volumes` when erasing. The record is deleted only once the target confirms. `forget: true` drops the record without touching the target.

#### Applications from a prebuilt image

An Application may run an image built elsewhere instead of building a repository: set `config.image` (the name **without** a tag, e.g. `quay.io/debezium/connect`) and optionally `config.imageTag` (default `latest`) on `POST /applications`, with no `source` and no `projectId`.

- No CI project, no pipeline, and **no container registry setting is required** — the target pulls the image from where it already lives. A private image needs the host (or cluster) to already hold credentials for it.
- `POST /applications/:id/deploy` deploys `config.imageTag`; `{ "tag": "3.1" }` deploys that tag instead. The deployment's `version` is the tag, so rollback is a redeploy of the previous one.
- On `ssh` and `agent` targets the generated `docker run` forwards **every runtime variable** of the environment into the container (`-e KEY`, values never on the command line). `config.port`, when set, is published and TCP health-checked; absent, nothing is published.
- `400 image_source_conflict` when an image is combined with a repository; `400 image_needs_container_runtime` for any runtime but `container`. `build`-scoped variables are refused (`build_secret_needs_repository`).
- **Not carried:** volumes, extra networks and a command override. Edit the service's `deployScript` for those (an edited script is never regenerated), or use a container stack. On `docker_swarm`, runtime variables are not applied to the service spec.

### Infra

Base path `/api/v1`. Session/Bearer auth + `X-Workspace-Id` as above, EXCEPT the `/infra/agent/*` routes which use agent-token auth. Guard sets: `read` = `requireRole('viewer')` + `requireScope('read:infra')`, `write` = `requireRole('editor')` + `requireScope('write:infra')`, `admin` = `requireRole('admin')` + `requireScope('write:infra')`.

#### `POST /api/v1/infra/agent/register`
Exchange an enrollment token for a long-lived agent token (node enrollment).
- **Auth:** agent token (join token in body; no session/workspace)
- **Path params:** none
- **Query:** none
- **Body:** `joinToken` string (10–400); `agentVersion` string (1–60, default `unknown`); `publicKey` PEM SPKI Ed25519 (optional — v1 agents omit it and stay on the HTTP poll path). PLAN_7 T5 adds `platform` (`linux` | `kubernetes` | `docker` | `windows`, default `linux`), `clusterName`, `environment` and `resource` (static attributes the host knows about itself)
- **Response:** `201` `{ nodeId, agentToken, intervalSeconds, wsUrl, credential, platform, clusterId, clusterUnbound }` — `credential` is `null` when no `publicKey` was supplied
- **Notes:** `joinToken` accepts **either** credential and routes on its prefix. `ibrjoin_` is the one-time token bound to an existing node row (unchanged). `ibrfleet_` is a fleet token: it **mints the node row here**, named from `resource["host.name"]`, stamped with the token's `roleTags`, and seeded with the token's `environment` when the body carries none. A host re-registering with the same fleet token and the same `host.name` **reclaims its existing row** (rotating its agent token, invalidating the old one) rather than creating a duplicate, so a wiped state file or a re-image does not sprawl the registry. 401 if the token is invalid, already consumed, revoked, expired or out of budget. 400 `invalid_public_key` for a malformed or non-Ed25519 key. 400 `windows_agent_disabled` for `platform: windows` unless `AGENT_WINDOWS_ENABLED=1` on the plane (PLAN_7 §55.18 — Windows ships last and behind a flag).

**T5 platform binding.** The platform is reported by the host and is what the plane RENDERS for: a
`kubernetes` agent gets the container-log tail plus pod enrichment, `docker` gets the json-file
driver, `windows` gets the Event Log. It cannot be changed by `PUT /telemetry/collectors/:nodeId` —
a request claiming to be a DaemonSet would otherwise get pod enrichment rendered for a bare VM.
`clusterName` is matched case-insensitively against `k8s_clusters` (PLAN_5 K0) and returned as
`clusterId`; a name matching nothing sets `clusterUnbound: true`, and the telemetry still ships
carrying `k8s.cluster.name` — it simply does not join to a cluster page until a cluster of that name
is connected. Enrollment SEEDS one log source for `kubernetes` (every container on the node) and
`docker` (the json-file driver) so `helm install` / `docker run` end with logs arriving; `linux` and
`windows` are not seeded, because there is no honest default for which file was meant. A node that
already has a collector row is never re-seeded.

#### `POST /api/v1/infra/agent/credential`
Register a new node client key for the WSS channel (PLAN_2 P1). Revokes the previous one.
- **Auth:** agent token (Bearer)
- **Path params:** none
- **Query:** none
- **Body:** `publicKey` — PEM SPKI **Ed25519** public key (max 4000 chars)
- **Response:** `{ id, nodeId, issuedAt, expiresAt, revokedAt, lastUsedAt }`
- **Notes:** 400 `invalid_public_key` for a malformed or non-Ed25519 key. Agents rotate here before expiry; the private half never leaves the host. Audit-logged (`node.credential_rotate`).

#### `WS /ws/agent`
Persistent agent channel (PLAN_2 P1). Sub-second command dispatch; the HTTP poll stays available as a fallback.
- **Auth:** agent token in the `Authorization: Bearer` header on the upgrade, **then** an Ed25519 signature over a server nonce
- **Handshake:** server `{ type: "challenge", nonce, expiresAt }` → client `{ type: "auth", signature }` (base64url over the raw nonce) → server `{ type: "ready", nodeId, intervalSeconds, credentialExpiresAt }`
- **Client → server:** `{ type: "ingest", payload }` · `{ type: "result", commandId, result }` · `{ type: "logs", payload }`
- **Server → client:** raw command envelopes (same shape as the poll endpoint) and `{ type: "result-ack", commandId, duplicate }`
- **Close codes:** `4401` invalid agent token · `4403` handshake refused (`no_credential` / `credential_expired` / `nonce_expired` / `bad_signature`) · `4408` handshake timeout · `4429` inbound rate limit · `4413` backpressure
- **Notes:** every refusal is audited as `node.agent_auth_refused` with the reason. This is application-layer mutual auth over WSS, not TLS-layer mTLS — see the header comment in `modules/infra/credentials.ts` for the tradeoff and what it does not defend against.

#### `POST /api/v1/infra/agent/ingest`
Agent heartbeat: push node metrics, status, and container stats.
- **Auth:** agent token (`Authorization: Bearer <agentToken>` — node key, not a session)
- **Path params:** none
- **Query:** none
- **Body:** `agentVersion` string (1–60, optional); `status` enum `online`|`degraded` (default `online`); `metrics` `{ cpu?, memory?, disk?, network? }` numbers (default `{}`); `containers` array (max 1000) of `{ id, name, image, status, cpuPct, memMb, restarts }` (default `[]`); `host` (optional) capacity incl. `agentOs`/`agentArch` — the binary's GOOS/GOARCH, what an upgrade release is chosen by (O5); `collectors` array (max 8, optional, PLAN_7 T1) of `{ name: fluentbit|otelcol, running, pid?, restarts, configVersion?, configHash?, bufferBytes?, recordsShipped?, recordsDropped?, lastError? }`
- **Response:** `{ ok: true }`
- **Notes:** metric writes are best-effort (ES may be down); heartbeat/containers still persist to Postgres. `collectors` is folded into `telemetry_collectors` — also best-effort, and also carried on the WSS `ingest` frame. No column on `infra_nodes` changed.

#### `GET /api/v1/infra/agent/commands`
Agent poll for pending commands; drained on read and marked `dispatched`.
- **Auth:** agent token (Bearer)
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ commands: [envelope] }` — envelope = `{ id, nodeId, issuedAt, expiresAt, actor: { type, id }, action, params, timeoutMs, signature }` (agent protocol v2, PLAN_2 §3.2)
- **Notes:** `logs` envelopes additionally carry the v1 top-level `type`/`requestId`/`container`/`unit` fields so pre-v2 agents keep working; those fields are NOT part of the signed payload. Draining settles `logs` commands as `ok` (their output flows over the log relay, not a result POST).

#### `GET /api/v1/infra/agent/pubkey`
Ed25519 public key the agent verifies every command envelope against (PLAN_2 §2.2).
- **Auth:** agent token (Bearer)
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ algorithm: "ed25519", publicKey, releasePublicKey }` — `publicKey` is SPKI PEM, per workspace, created on first use and held in the vault. `releasePublicKey` (DATADOG_IMPLT_2 O5) is the **deployment-wide** key agent release manifests are signed with — a separate key, so a workspace command key alone cannot name a binary; `null` if it could not be read

#### `POST /api/v1/infra/agent/selftest`
Prove the state file still authenticates (DATADOG_IMPLT_2 O5). A downloaded agent binary must pass this before an upgrade swaps it in, and again after the swap or it rolls back.
- **Auth:** agent token (Bearer)
- **Body:** `ts` ISO datetime; `signature` base64url Ed25519 over `ibrahim-selftest:<nodeId>:<ts>` with the node's credential private key
- **Response:** `{ ok: true, nodeId, credentialExpiresAt }`
- **Notes:** read-only and harmless to replay, so a ±120 s window replaces a nonce (it spends no WS handshake nonce the running agent may need). 401 bad signature · 409 `selftest_stale` · `selftest_no_credential` · `selftest_credential_expired`.

#### `POST /api/v1/infra/agent/commands/:id/result`
Agent reports the outcome of one command.
- **Auth:** agent token (Bearer)
- **Path params:** `id` uuid — command id
- **Query:** none
- **Body:** `status` `ok|failed|rejected|timeout`; `exitCode` int (nullable); `stdout`/`stderr` strings; `durationMs` int; `agentVersion` string
- **Response:** `{ ok: true, duplicate }`
- **Notes:** idempotent — a replayed POST returns `duplicate: true` and does not re-settle the command. 404 if the command does not belong to this node. `stdout`/`stderr` are truncated to `INFRA_COMMAND_OUTPUT_MAX_BYTES`.

#### `POST /api/v1/infra/agent/logs`
Agent relays log lines for an in-flight log-stream request to SSE subscribers.
- **Auth:** agent token (Bearer)
- **Path params:** none
- **Query:** none
- **Body:** `requestId` uuid; `lines` array of strings (each max 8000, up to 500, default `[]`); `eof` boolean (default false)
- **Response:** `{ ok: true }`
- **Notes:** 404 if the request is unknown or does not belong to this node. Publishes to realtime channel `node-logs:{requestId}`.

#### Agent upgrades (DATADOG_IMPLT_2 O5)

Releases live in object storage under `agent-releases/<version>/` (binaries + `manifest.json` + `manifest.sig`), published on the plane with `npm run agent:release -- ../agent-go/dist`, which signs the manifest with the release key. Releases are immutable. A rollout upgrades a workspace's eligible Fleet Agents in cumulative-percentage stages; a node counts as applied only when it heartbeats on the target version.

##### `GET /api/v1/infra/agent-releases`
- **Auth:** viewer + `read:infra`
- **Response:** `{ items: [{ version, createdAt, artifacts: [{ os, arch, file, sha256, size }], verified, problem }], storageError, fleet: [{ nodeId, name, status, agentVersion, platform, agentOs, agentArch, reason }], minUpgradableVersion, storageConfigured }`
- **Notes:** an unsigned or tampered release is listed with `verified: false` and the `problem`, never hidden. `fleet[].reason` is why a rollout cannot touch that node (container platform · agent below `AGENT_UPGRADE_MIN_VERSION` · no build target reported · `agent-upgrade` not in its policy · approval required), `null` when it can. An unreachable bucket is `storageError`, not a 500.

##### `POST /api/v1/infra/agent-rollouts`
- **Auth:** admin + `write:infra`
- **Body:** `targetVersion` string; `stages` ascending ints ending at 100 (default `[5,25,50,100]`); `soakMinutes` 0–1440 (default 10); `maxFailures` (default 0); `upgradeTimeoutSeconds` 60–3600 (default 300); `nodeIds` uuid[] (optional — omitted = every eligible node)
- **Response:** `201` `{ rollout, excluded: [{ nodeId, name, reason }] }` — `rollout` as below, with the first stage already issued
- **Notes:** the release is read from storage and must verify (409 `release_unverified`); its manifest + signature are snapshotted on the rollout and re-verified per stage. 409 `rollout_active` (one running/paused per workspace) · `no_eligible_nodes` · `nodes_not_upgradable` (explicit `nodeIds` that include an ineligible node are refused, not shrunk). Audited `agent_rollout.create`.

##### `GET /api/v1/infra/agent-rollouts` · `GET /api/v1/infra/agent-rollouts/:id`
- **Auth:** viewer + `read:infra`
- **Response:** `{ items: [rollout] }` (newest 20) · `rollout` with `nodes` — `rollout = { id, targetVersion, stages, soakMinutes, maxFailures, upgradeTimeoutSeconds, status: running|paused|completed|failed|cancelled, statusReason, currentStage, counts: { total, pending, upgrading, applied, failed, rolled_back, skipped }, failures, stageProgress: [{ index, percent, total, applied, failed, skipped, upgrading, pending, soakEndsAt }], createdBy, createdAt, updatedAt, completedAt }`; `nodes[] = { nodeId, name, nodeStatus, currentVersion, fromVersion, stage, status, error, commandId, startedAt, appliedAt }`

##### `POST /api/v1/infra/agent-rollouts/:id/pause` · `…/resume` · `…/cancel`
- **Auth:** admin + `write:infra`
- **Body:** resume only — `maxFailures` int (optional), `retryFailed` boolean (default false)
- **Response:** the rollout with `nodes`
- **Notes:** the engine pauses on its own when failures exceed `maxFailures` (`agent_rollout.auto_pause`). Resume refuses to re-enter that condition (409 `failures_exceed_limit`) unless the limit is raised or failed nodes are retried. Cancel skips pending nodes; an upgrade already sent is still settled. 409 `rollout_not_running` / `rollout_not_paused` / `rollout_finished`.

**`agent-upgrade` command.** Params `{ version, os, arch, url (presigned), sha256, size, manifest (the exact signed canonical JSON string), manifestSignature, timeoutSeconds }`. Only a rollout issues it — `POST /infra/nodes/:id/commands` (and every other issuer) answers 400 `agent_upgrade_via_rollout`. The node's policy must allow it. A node mid-upgrade reads `status: upgrading` until it heartbeats on a different version; a restored binary reports a `failed` result whose stderr starts `rolled_back:`.

#### `GET /api/v1/infra/fleet-tokens`
List the workspace's fleet enrollment tokens (newest first, max 200). The token value itself is never returned.
- **Auth:** viewer + `read:infra`
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ items: [{ id, workspaceId, name, roleTags, environment, maxUses, uses, remaining, expiresAt, lastUsedAt, revokedAt, active, createdBy, createdAt }] }` — `remaining` is null when uncapped; `active` is computed (unrevoked **and** unexpired **and** within budget)

#### `POST /api/v1/infra/fleet-tokens`
Mint a **reusable** enrollment token that creates a node row per registration.
- **Auth:** admin + `write:infra`
- **Path params:** none
- **Query:** none
- **Body:** `name` string (1–200); `roleTags` string array (each 1–60, max 30, default `[]`); `environment` nullable string (1–80); `maxUses` nullable int 1–100000; `expiresInDays` nullable int 1–365
- **Response:** `201` serialized fleet token + `token` (prefix `ibrfleet_`, returned exactly once)
- **Notes:** Audit-logged (`fleet_token.create`). Admin rather than editor: it is strictly more powerful than the node-create it replaces, and it keeps working after the person who made it is gone. `maxUses` counts nodes **created**, not registrations — a host reclaiming its own row does not spend budget.

#### `POST /api/v1/infra/fleet-tokens/:id/revoke`
Revoke a fleet token. Nodes it already enrolled are unaffected — they hold their own agent tokens.
- **Auth:** admin + `write:infra`
- **Path params:** `id` — fleet token id
- **Query:** none
- **Body:** none
- **Response:** serialized fleet token (`active: false`)
- **Notes:** Audit-logged (`fleet_token.revoke`). Revoke, never delete: the nodes it enrolled point back at the row, and how a host got into the registry is the first question asked about an unexpected one.

#### `GET /api/v1/infra/nodes`
List infra nodes in the workspace (cursor-paginated).
- **Auth:** viewer + `read:infra`
- **Path params:** none
- **Query:** `limit` int 1–MAX_LIMIT (default DEFAULT_LIMIT); `cursor` opaque string
- **Body:** none
- **Response:** `{ items: [serialized node], nextCursor }` — node = `{ id, workspaceId, name, roleTags, agentVersion, status, lastSeenAt, cloud, ssh, enrolled, containerCount, createdBy, createdAt, updatedAt }`

#### `POST /api/v1/infra/nodes`
Create a node and mint its one-time join token.
- **Auth:** editor + `write:infra`
- **Path params:** none
- **Query:** none
- **Body:** `name` string (1–200); `roleTags` string array (each 1–60, max 30, default `[]`); `cloud` nullable `{ provider, region?, instanceType?, hourlyCostUsd? }`; `ssh` nullable `{ host, port(default 22), user }`; `sshPrivateKey` PEM string (1–64000, optional, write-only → vault)
- **Response:** `201` serialized node + `joinToken` (returned exactly once)
- **Notes:** Audit-logged.

#### `GET /api/v1/infra/nodes/:id`
Fetch a single node.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** none
- **Response:** serialized node

#### `PATCH /api/v1/infra/nodes/:id`
Update node fields; optionally replace the vault SSH key.
- **Auth:** editor + `write:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** (all optional) `name` (1–200); `roleTags` (array, each 1–60, max 30); `cloud` nullable cloud info; `ssh` nullable ssh config; `sshPrivateKey` (1–64000)
- **Response:** serialized node
- **Notes:** Audit-logged.

#### `POST /api/v1/infra/nodes/:id/rotate-join-token`
Mint a fresh one-time join token and clear the current agent token (re-enroll a wiped agent).
- **Auth:** editor + `write:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** none
- **Response:** `{ joinToken }`
- **Notes:** Audit-logged.

#### `DELETE /api/v1/infra/nodes/:id`
Delete a node and purge its vault secrets.
- **Auth:** editor + `write:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** none
- **Response:** `204` (empty)
- **Notes:** Audit-logged.

#### `GET /api/v1/infra/nodes/:id/metrics`
Time-series for one node metric axis.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** `range` enum `15m`|`1h`|`6h`|`24h`|`7d` (default `1h`); `metric` enum `cpu`|`memory`|`disk`|`network` (default `cpu`); `step` int 5–86400 seconds (optional)
- **Body:** none
- **Response:** `{ metric, range, step, points }`

#### `GET /api/v1/infra/nodes/:id/containers`
Last-reported container stats for a node.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** none
- **Response:** `{ items: [container stat], reportedAt }`

#### `GET /api/v1/infra/nodes/:id/logs`
SSE stream of node logs — queues a log command to the agent and relays pushed lines.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** exactly one of `container` (1–255) or `unit` (1–255); `lastEventId` optional (SSE resume)
- **Body:** none
- **Response:** SSE stream on channel `node-logs:{requestId}` (`log` events `{ line }`, terminal `eof` event)
- **Notes:** 409 `node_offline` if the agent is offline.

#### `POST /api/v1/infra/nodes/:id/terminal`
Open an audited browser SSH terminal session; returns a WS ticket.
- **Auth:** admin + `write:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** `record` boolean (default false — records full transcript to object storage)
- **Response:** `201` `{ sessionId, sessionToken, wsUrl, expiresAt }`
- **Notes:** 400 `node_no_ssh` if no ssh config; 400 `node_no_ssh_key` if no vault key. `wsUrl` points at the terminal WS bridge (below). Audit-logged (`node.terminal_open`).

#### `POST /api/v1/infra/nodes/:id/commands`
Issue a signed command to a node's agent (PLAN_2 P0).
- **Auth:** editor + `write:infra` — dual-control actions additionally need `approvedBy`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** `action` one of `logs · service-status · restart-service · stop-service · start-service · docker-restart · docker-stop · docker-start · pm2-restart · pm2-stop · run-script · run-powershell · file-list · file-read · file-write · file-delete · reboot · collect · telemetry-apply`; `params` object validated per action; `timeoutMs` int 1000–600000 (default `INFRA_COMMAND_DEFAULT_TIMEOUT_MS`); `approvedBy` uuid
- **Response:** `201` `{ id, workspaceId, nodeId, action, params, actor: { type, id }, approvedBy, status, timeoutMs, issuedAt, expiresAt, dispatchedAt, settledAt, result }`
- **Notes:** enforced in order — node enrolled and online (409 `node_not_enrolled` / `node_offline`), per-node allowlist (403), dual control (409 `approval_required` / `approval_self`, 400 `approver_not_admin`). A rejected command is never persisted and never reaches Redis. Audit-logged (`node.command_issue`) with the params hash, not the params.

#### `GET /api/v1/infra/nodes/:id/commands`
Command history for a node, newest first.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** `limit` int 1–200 (default 50)
- **Body:** none
- **Response:** `{ items: [command] }` — each with its `result` inlined or `null`

#### `GET /api/v1/infra/commands/:id`
Fetch one command with its result.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` uuid — command id
- **Query:** none
- **Body:** none
- **Response:** command object (as above)
- **Notes:** 400 `invalid_command` if not a UUID; scoped to the active workspace.

#### `GET /api/v1/infra/nodes/:id/commands/stream`
SSE feed of command state changes for a node.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** `lastEventId` optional (SSE resume)
- **Body:** none
- **Response:** SSE stream on channel `node-commands:{nodeId}`, `command` events carrying the serialized command
- **Notes:** fires on issue and on result — `pending → dispatched → ok|failed|rejected|timeout`.

#### `GET /api/v1/infra/nodes/:id/policy`
Effective per-node command allowlist.
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** none
- **Response:** `{ nodeId, allowedActions, allowedPaths, allowedServices, requiresApproval, explicit }`
- **Notes:** `explicit: false` means no policy row — defaults are the read-only actions (`logs`, `service-status`, `collect`) with `run-script`/`run-powershell`/`reboot` under dual control.

#### `PUT /api/v1/infra/nodes/:id/policy`
Replace the per-node command allowlist.
- **Auth:** admin + `write:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** any of `allowedActions` (action names), `allowedPaths` (absolute prefixes, max 100), `allowedServices` (unit names or `"*"`, max 200), `requiresApproval` (action names)
- **Response:** the effective policy
- **Notes:** omitted fields keep their current value. Read-only actions are always merged back in. Mutating service actions require an explicit `allowedServices` entry; all `file-*` actions require an explicit `allowedPaths` prefix. Audit-logged (`node.policy_update`).

#### `GET /api/v1/infra/nodes/:id/credential`
Client-credential state and live-channel presence for a node (PLAN_2 P1).
- **Auth:** viewer + `read:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** none
- **Response:** `{ credential: { id, nodeId, issuedAt, expiresAt, revokedAt, lastUsedAt } | null, connected }`
- **Notes:** `connected: true` means some process is holding the node's WSS socket; `false` means the node is on the poll fallback (or gone).

#### `POST /api/v1/infra/nodes/:id/rotate-cert`
Revoke the node's client credential **and** its agent token (PLAN_2 P1).
- **Auth:** admin + `write:infra`
- **Path params:** `id` — node id
- **Query:** none
- **Body:** none
- **Response:** `{ revoked, joinToken }`
- **Notes:** the socket auth fails immediately and the node must re-enrol with the returned join token. Use for a suspected-compromised host — routine rotation is agent-initiated via `POST /infra/agent/credential`. Audit-logged (`node.rotate_cert`).

#### `GET /api/v1/infra/k8s/:targetId/namespaces`
List Kubernetes namespaces for a target.
- **Auth:** viewer + `read:infra`
- **Path params:** `targetId` — must be a UUID
- **Query:** none
- **Body:** none
- **Response:** `{ items: [...] }`
- **Notes:** 400 `invalid_target` if targetId is not a UUID.

#### `GET /api/v1/infra/k8s/:targetId/pods`
List pods in a namespace.
- **Auth:** viewer + `read:infra`
- **Path params:** `targetId` — UUID
- **Query:** `namespace` (1–253, defaults to `default`)
- **Body:** none
- **Response:** `{ items: [...] }`
- **Notes:** 400 `invalid_target` if targetId is not a UUID.

#### `GET /api/v1/infra/k8s/:targetId/deployments`
List deployments in a namespace.
- **Auth:** viewer + `read:infra`
- **Path params:** `targetId` — UUID
- **Query:** `namespace` (1–253, defaults to `default`)
- **Body:** none
- **Response:** `{ items: [...] }`
- **Notes:** 400 `invalid_target` if targetId is not a UUID.

#### `GET /api/v1/infra/k8s/:targetId/events`
List events in a namespace.
- **Auth:** viewer + `read:infra`
- **Path params:** `targetId` — UUID
- **Query:** `namespace` (1–253, defaults to `default`)
- **Body:** none
- **Response:** `{ items: [...] }`
- **Notes:** 400 `invalid_target` if targetId is not a UUID.

#### `GET /api/v1/infra/cost`
Estimate infra cost across the workspace over a range.
- **Auth:** viewer + `read:infra`
- **Path params:** none
- **Query:** `range` enum `15m`|`1h`|`6h`|`24h`|`7d` (default `24h`)
- **Body:** none
- **Response:** cost estimate object (from `estimateCost`)

#### `WS /ws/node-terminal` (terminal bridge)
WebSocket SSH terminal bridge established from the `POST .../terminal` response `wsUrl`.
- **Auth:** hub ticket verified on WS upgrade — connection URL carries `?session={sessionId}&token={sessionToken}`. The token must be a valid ticket that includes channel `node-terminal:{session}`, and the Redis session (single-use, consumed on connect) must match the ticket's `userId`.
- **Connection URL:** `{PUBLIC_URL as ws/wss}/ws/node-terminal?session=<sessionId>&token=<sessionToken>` (from `wsUrl`)
- **Query:** `session` — sessionId; `token` — sessionToken from the terminal POST
- **Messages (client→server):** JSON frames `{ type: "stdin", data }` or `{ type: "resize", cols, rows }`; raw text is treated as stdin
- **Messages (server→client):** raw shell stdout/stderr as UTF-8 text; `{ type: "error", message }` on failure
- **Notes:** Close codes — `4401` invalid ticket / expired session, `4404` node unavailable, `4412` node has no ssh key. `terminal.start`/`terminal.stop` are audited; with `record=true` the transcript is uploaded to object storage on close. Not under `/api/v1`; mounted directly on the HTTP server via the upgrade handler.

### Cloud Accounts

Provider account credentials (AWS, GCP, Azure, DigitalOcean, Linode, Cloudflare) held in the workspace so the platform can enumerate resources and pull billing. Mounted under `/api/v1/cloud-accounts`. Secret material is written to the vault under (`cloud`, accountId, key) and is **never** serialized in list/get/create responses — those carry only `{ set: true }` presence flags. Plaintext is returned only by the reveal route (credential-class: admin + session).

Provider enum: `aws` | `gcp` | `azure` | `digitalocean` | `linode` | `cloudflare`. Each provider declares a strict config + secret schema (validated on write; unknown secret keys → 400 `unknown_secret_keys`):

| Provider | `config` (non-secret) | `secrets` (→ vault) |
|---|---|---|
| `aws` | `region` (string, required), `roleArn` (string, optional), `externalId` (string, optional) | `accessKeyId`, `secretAccessKey`, `sessionToken` — all optional (see AWS auth modes below) |
| `gcp` | `projectId` (string, required) | `serviceAccountJson` (string, required — validated as JSON) |
| `azure` | `subscriptionId` (string, required) | `tenantId`, `clientId`, `clientSecret` (all required) |
| `digitalocean` | — | `token` (required; a read-only `api:read` token is recommended) |
| `linode` | — | `token` (required) |
| `cloudflare` | `accountId` (string, required) | `apiToken` (required) |

**AWS auth modes** — an aws account authenticates one of two ways (resolved per call, shared by ping/resources/cost/metrics):
- **Static keys:** provide `accessKeyId` + `secretAccessKey` (+ optional `sessionToken`), no `roleArn`.
- **Cross-account role:** set `config.roleArn` (+ optional `config.externalId`). The platform's own ambient identity (task/instance role or env creds) calls `AssumeRole` for temporary credentials — the customer grants access via a role trust + external id and never shares keys. If static keys *and* `roleArn` are both present, the keys are used as the base identity for the assume.
- An aws account with neither a `roleArn` nor `accessKeyId`+`secretAccessKey` resolves to `wrong_credentials` (creation still succeeds with `status='error'`).

**Account object (response):** `{ id, workspaceId, name, provider, config, secrets, status, statusMessage, lastCheckedAt, createdBy, createdAt, updatedAt }`. `secrets` masked as `{ [key]: { set: true } }`. `status` ∈ `connected` | `error` | `unknown`.

#### `GET /api/v1/cloud-accounts`
List cloud accounts in the workspace.
- **Auth:** viewer + `read:infra`
- **Path params:** none
- **Query:** `limit` (int 1–100, default DEFAULT_LIMIT), `cursor` (string, optional), `provider` (provider enum, optional filter)
- **Body:** none
- **Response:** `{ items: [account], nextCursor }`. Secret presence flags from `vault.listKeys('cloud', id)`; values never returned.

#### `POST /api/v1/cloud-accounts`
Connect a cloud account (validates config+secrets against the provider schema, then pings the provider).
- **Auth:** editor + `write:infra`
- **Path params:** none
- **Query:** none
- **Body:** `name` (string 1–120), `provider` (provider enum), `config` (record, default `{}`, re-validated per provider), `secrets` (record of string, default `{}`, keys validated against the provider's `secretKeys`)
- **Response:** `201`, serialized account (secret keys reflect the submitted `secrets`). Initial `status` reflects the ping result (`connected`/`error`).
- **Notes:** Provider ping failure does not block creation — the account is stored with `status='error'` and `statusMessage` set. Non-empty secret strings are written to the vault. Writes audit `cloud_account.create`. Accepts `Idempotency-Key`.

#### `GET /api/v1/cloud-accounts/:id`
Fetch one cloud account.
- **Auth:** viewer + `read:infra`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** serialized account with masked secret presence flags. `404 cloud_account` if not in the workspace.

#### `PATCH /api/v1/cloud-accounts/:id`
Update an account's name, config, and/or secrets.
- **Auth:** editor + `write:infra`
- **Path params:** `id`
- **Query:** none
- **Body:** all optional — `name` (string 1–120), `config` (record, merged then re-validated), `secrets` (record of string|null — PATCH semantics: absent = keep, `null` = clear, string = replace). `provider` is rejected (`400 provider_immutable`).
- **Response:** serialized account (unchanged existing row if body is empty).
- **Notes:** If config or any secret changes, `status` → `unknown`, `statusMessage` cleared. Secret writes go to the vault. Writes audit `cloud_account.update`. Accepts `Idempotency-Key`.

#### `DELETE /api/v1/cloud-accounts/:id`
Delete a cloud account and its vault secrets.
- **Auth:** editor + `write:infra`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `204` no content.
- **Notes:** Removes all vault secrets (`vault.removeAll('cloud', id)`). Writes audit `cloud_account.delete`. `409 account_in_use` (includes `dependents`) if referenced by other resources.

#### `POST /api/v1/cloud-accounts/:id/test`
Re-validate stored credentials against the provider.
- **Auth:** editor + `write:infra`
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `PingResult` `{ ok, latencyMs, message }`. Persists fresh `status` (`connected`/`error`)/`statusMessage` (the ping message)/`lastCheckedAt`.

#### `POST /api/v1/cloud-accounts/:id/reveal`
Reveal the plaintext credentials for a stored account.
- **Auth:** **admin + session only** (credential-class; bearer API tokens rejected with `403`)
- **Path params:** `id`
- **Query:** none
- **Body:** none
- **Response:** `{ secrets: Record<string, string> }` — the decrypted secret map from the vault (e.g. `{ accessKeyId, secretAccessKey }`).
- **Notes:** Scoped to the current (`X-Workspace-Id`) workspace. `404 cloud_account` if not found or the vault returns no value. Writes `cloud_account.reveal` audit event (metadata: `accountId`, revealed `keys`). Accepts `Idempotency-Key`.

#### `GET /api/v1/cloud-accounts/:id/resources`
List live resources owned by the account (compute, databases, storage, load balancers, …), discovered via the provider driver using the stored credentials.
- **Auth:** viewer + `read:infra`
- **Path params:** `id`
- **Query:** `type` (string, optional — filter by resource type), `region` (string, optional)
- **Body:** none
- **Response:** `{ items: CloudResource[] }` where `CloudResource = { id, type, name, region, status, metadata }`. `type` is provider-normalized (`compute` | `database` | `storage` | `loadbalancer` | `network` | `cdn` | `serverless` | `other`).
- **Notes:** Proxied live from the provider driver using the vault-stored secrets. Per provider: DigitalOcean/Linode/Cloudflare over their JSON REST APIs; Azure over ARM; GCP via the Compute aggregated list (service-account JWT); **AWS via a hybrid driver** — SDK v3 per-service clients for the XML APIs: EC2 `DescribeInstances` (type, CPU arch, private/public IP, VPC/subnet, security groups, AMI, volumes, AZ, tags), VPC/subnets/security groups/NAT gateways and `DescribeVpnConnections` (per-tunnel `VgwTelemetry`: status + accepted-route/BGP telemetry) → `network`, ELBv2 load balancers with target-group health, RDS `DescribeDBInstances` (engine, storage, Multi-AZ, read replicas, backups), Auto Scaling groups, and S3 `ListBuckets` (`storage`) — with per-bucket detail (region via `GetBucketLocation`, `versioning`, `encryption` algorithm, and `sizeBytes`/`objectCount` from CloudWatch daily storage metrics; detail capped at the first 50 buckets, each call failure-tolerant); EKS `ListClusters`+`DescribeCluster` (`compute` — version/platform/endpoint, plus best-effort node/pod counts fetched from the cluster's k8s API using an IAM-signed `k8s-aws-v1.` bearer token over the cluster's private CA), CloudFront `ListDistributions` (`cdn` — domain/aliases/origins/enabled), ElastiCache `DescribeCacheClusters` (`database` — engine/nodeType/nodes), and DynamoDB `ListTables`+`DescribeTable` (`database` — item count/size/billing mode, first 50 tables); plus hand-rolled SigV4 + fetch for the JSON APIs: Lambda `ListFunctions` (`serverless` — runtime/memory/timeout/handler) and ECS `ListClusters`+`DescribeClusters` (`compute` — container-instance/task/service counts). If a role is configured (`config.roleArn`) the driver STS-assumes it once and shares the creds across both paths. Rich per-resource fields land in `metadata` (with a `metadata.service` tag). A single AWS service failing on a non-credential error is skipped (partial results); credential failures propagate. `502 provider_unreachable` on connect/non-auth failure; `400 wrong_credentials` when the provider rejects the credentials (`401`/`403`/AWS auth errors) or a required secret is missing.

- **DigitalOcean architecture inventory:** all API list operations are paginated. The driver returns Droplets (`compute`); VPCs, VPC peerings, cloud firewalls, reserved IPs, and DNS domains (`network`); managed databases (`database`); load balancers; block volumes, snapshots, and container registries (`storage`); Kubernetes clusters (`compute`); App Platform apps and Functions namespaces (`serverless`); and Spaces CDN endpoints (`cdn`). Relationships are normalized into metadata for topology rendering: `vpcId`, `vpcIds`, `dropletIds`, `volumeIds`, Kubernetes node `dropletId`, snapshot `resourceId`, and CDN `spaceName`. Droplets require `droplet:read`; services hidden by narrower custom token scopes are skipped, so discovery returns every service the token can access. Use a read-only `api:read` token for complete inventory (`account:read` is also needed by account test/ping; `billing:read` is needed by `/cost`). Sensitive fields that may be embedded in provider responses—database passwords, App Platform environment values, DNS zone files, and Functions namespace keys—are never included in resource metadata. Spaces buckets themselves use separate S3-compatible Spaces credentials and cannot be fully listed with the cloud-account bearer token; a Space is inferred only when referenced by a CDN endpoint.

- **Required ALB routing metadata (frontend supported; backend driver change still required):** an ELBv2 `loadbalancer` resource with `metadata.lbType = "application"` should include `metadata.listeners: [{ listenerArn, protocol, port, sslPolicy?, certificateArns: string[], defaultActions: AlbAction[], rules: [{ ruleArn, priority, isDefault, conditions: [{ field, values: string[] }], actions: AlbAction[] }] }]`. An `AlbAction` has `{ type, order?, targetGroupArn? }` and may additionally contain normalized `targetGroups`, `forwardConfig`, `redirectConfig`, or `fixedResponseConfig` data. Listener/rule discovery should be best-effort so an ALB can still be returned when the caller lacks `elasticloadbalancing:DescribeListeners` or `elasticloadbalancing:DescribeRules`.

- **Frontend usage:** the architecture page's **Live VPC** topology is derived entirely client-side from this inventory — EC2 `metadata.vpcId`/`subnetId`, subnet `metadata.vpcId`, NAT `metadata.subnetId`, LB `metadata.vpcId`, and, when present, the LB's nested `metadata.listeners[].rules[]` form the VPC → subnet → EC2/NAT and VPC → ALB → listener → rule trees. No server-side infra-topology endpoint exists (the `/topology/graph` endpoint is the data-platform dependency graph, not cloud infra). **Planned (optional):** a server-computed `/cloud-accounts/:id/topology` could return normalized nodes+edges if client-side derivation becomes a bottleneck.

- **DigitalOcean frontend topology:** use each VPC resource plus `metadata.vpcId` on Droplets, managed databases, load balancers, and Kubernetes clusters for containment. Join `dropletIds`/`volumeIds`, Kubernetes node `dropletId`, VPC peering `vpcIds`, and firewall/reserved-IP metadata for cross-links.

#### `GET /api/v1/cloud-accounts/:id/cost`
Billing / cost breakdown for the account over a period.
- **Auth:** viewer + `read:infra`
- **Path params:** `id`
- **Query:** `from` (ISO date, optional — defaults to start of current month), `to` (ISO date, optional — defaults to now)
- **Body:** none
- **Response:** `{ provider, currency, total, items, period: { from, to } }` where each `items[]` = `{ service, sku, cost, currency, unit }`. Pulled from the provider's cost/billing API — AWS Cost Explorer (grouped by SERVICE), Azure Cost Management (grouped by ServiceName), DigitalOcean/Linode account billing. **AWS** also includes `budgets: [{ name, type, timeUnit, limit, actual, forecast, currency }]` from the Budgets API (`DescribeBudgets`, account id resolved via STS) — best-effort: omitted/empty when budget access is not granted, never fails the cost call.
- **Notes:** `502 provider_unreachable` on failure; `403 billing_scope_missing` when the credentials lack billing access (AWS Cost Explorer denied) or the provider exposes no live cost API — Cloudflare and GCP always return `403 billing_scope_missing` (GCP cost requires a BigQuery billing export).
- **Frontend usage:** the architecture Billing panel drives this with `from`/`to` (This month / Last month / Last 3 mo / This year / Last year / custom range) and renders `items`, `total`, and AWS `budgets`.
- **Planned — Savings Plans & credits (NOT yet implemented):** the AWS driver (`awsDriver.getCost` in `modules/cloud-accounts/drivers.ts`) currently pulls only `UnblendedCost` grouped by `SERVICE`. To surface Savings Plans utilization and credit/refund line items the driver must add:
  - **Credits / refunds:** a second `GetCostAndUsage` call grouped by `RECORD_TYPE` (or `Metrics: ['NetUnblendedCost']` alongside `UnblendedCost`), so `Usage` / `Credit` / `Refund` / `Tax` net out. Surface as a new `records?: [{ recordType, amount, currency }]` field (e.g. `Credit` negative).
  - **Savings Plans:** `GetSavingsPlansUtilization` (Cost Explorer, `ce` service, `us-east-1`) → total commitment, used commitment, unused commitment, net savings. Surface as a new `savingsPlans?: { commitment, used, unused, netSavings, utilizationPct, currency }` field.
  - Both are best-effort like `budgets` — a `403`/access failure must omit the field, never break `/cost`. When present, the Billing panel replaces its "Savings & Credits — needs backend" placeholder with live values.

#### `GET /api/v1/cloud-accounts/:id/metrics`
CloudWatch timeseries for one metric (AWS accounts only).
- **Auth:** viewer + `read:infra`
- **Path params:** `id`
- **Query:** `namespace` (string, default `AWS/EC2`), `metric` (string, default `CPUUtilization`), `stat` (`Average`|`Sum`|`Minimum`|`Maximum`|`SampleCount`, default `Average`), `dimensionName` + `dimensionValue` (both optional — e.g. `InstanceId`=`i-…`), `range` (`15m`|`1h`|`6h`|`24h`|`7d`, default `1h`), `period` (int seconds 60–86400, optional — defaults to ~200 points bounded to a 60s multiple)
- **Body:** none
- **Response:** `{ namespace, metric, stat, range, period, points: [{ t, value }] }` (points sorted ascending by time) — from CloudWatch `GetMetricStatistics`.
- **Notes:** AWS only — other providers → `400 metrics_unsupported`. STS-assumes `config.roleArn` when set. `502 provider_unreachable` / `400 wrong_credentials` on driver failure.
- **Frontend usage:** the Resources panel and Live VPC topology spark 6h series per resource — EC2 (`AWS/EC2` `CPUUtilization`/`NetworkIn`/`NetworkOut`, dim `InstanceId`), NAT (`AWS/NATGateway` `BytesOutToDestination`/`ActiveConnectionCount`, dim `NatGatewayId`), RDS (`AWS/RDS` `CPUUtilization`/`DatabaseConnections`, dim `DBInstanceIdentifier`).
- **Limitation:** the endpoint accepts a single `dimensionName`/`dimensionValue` pair, so metrics needing two dimensions can't be queried here — notably S3 `BucketSizeBytes` (needs `BucketName` **and** `StorageType`). The frontend reads S3 size/object counts from the `/resources` bucket `metadata` instead (already computed there). **Planned:** accept repeated `dimensionName`/`dimensionValue` pairs (or a `dimensions` array) to unblock multi-dimension metrics like S3 storage.

### Kubernetes (PLAN_5 K0/K1)

First-class clusters plus a generic read model, mounted under `/api/v1/k8s`. **Additive:** the four `/api/v1/infra/k8s/:targetId/*` routes are unchanged and still resolve by deploy-target id; the `kubernetes` deploy driver is untouched.

A cluster is defined by its `connection` mode — where the credential lives, never the credential itself:

| Mode | Credential source | Set by |
|---|---|---|
| `kubeconfig` | vault (`cluster`, clusterId, `kubeconfig`) | pasted kubeconfig |
| `deploy_target` | vault (`deployment`, targetId, `kubeconfig`) — **read, never copied** | adopting a `deploy_targets` row of type `kubernetes` |
| `cloud_eks` | IAM creds on the cloud account → `k8s-aws-v1.` bearer token minted per use | importing an EKS cluster |
| `cloud_doks` | DO API token on the cloud account → short-lived kubeconfig fetched per use | importing a DOKS cluster |

Roles: reads are viewer + `read:k8s`. Test/probe/sync are editor + `write:k8s`. Create/patch/delete are **admin** + `write:k8s` — registering a cluster wires a credential with cluster-wide reach.

Supported `:kind` values (lowercase plural): `namespaces`, `nodes`, `pods`, `deployments`, `statefulsets`, `daemonsets`, `replicasets`, `jobs`, `cronjobs`, `services`, `endpoints`, `ingresses`, `configmaps`, `secrets`, `serviceaccounts`, `persistentvolumeclaims`, `persistentvolumes`, `storageclasses`, `horizontalpodautoscalers`, `poddisruptionbudgets`, `events`, `crds`.

Every kind returns the same summary shape: `{ kind, apiVersion, name, namespace, uid, resourceVersion, status, createdAt, labels, ownerReferences, detail }` — `detail` carries the kind-specific columns.

#### `GET /api/v1/k8s/meta`
Capability discovery: `{ providers, distributions, kinds, cachedKinds, verbs, verbKinds, alertChecks, unhealthyStatuses }`. Auth: viewer + `read:k8s`. The last two are K3 — the alert-rule picker and the unhealthy filter are driven off this, so a new check or status word appears in the UI without a frontend release.

#### `GET /api/v1/k8s/clusters`
List clusters with the newest health snapshot attached.
- **Query:** `status` (`unknown`|`connected`|`degraded`|`error`), `provider`, `q` (name contains)
- **Response:** `{ items: [{ id, name, provider, region, distribution, version, status, connectionMode, context, deployTargetId, cloudAccountId, cloudResourceId, labels, lastSeenAt, lastError, health }] }`

#### `POST /api/v1/k8s/clusters`
Register a cluster (admin). Probes once before responding, so bad credentials fail on the page that created them.
- **Body:** `{ name, provider?, region?, distribution?, labels?, connect, defaultAlerts? }` where `connect` is one of `{ mode: "kubeconfig", kubeconfig, context? }`, `{ mode: "deploy_target", targetId, context? }`, `{ mode: "cloud", cloudAccountId, clusterRef, region? }`
- **Response:** `201` cluster (with `health`) plus `alertRulesCreated`. `409 cluster_exists` on a duplicate name.
- The workspace's **first** cluster installs the default alert pack (see *Default alert pack* below) unless `defaultAlerts: false`; `alertRulesCreated` is how many rules that added, `0` for every later cluster.

#### `GET|PATCH|DELETE /api/v1/k8s/clusters/:id`
Read / edit / remove. PATCH accepts `{ name?, provider?, region?, distribution?, labels?, kubeconfig?, context? }`; `kubeconfig` is rejected with `400 kubeconfig_not_editable` unless the mode is `kubeconfig` (rotate cloud and adopted credentials at their source). DELETE drops the registry row, its health history and its resource cache — an adopted target's vault secret is **not** touched.

#### `POST /api/v1/k8s/clusters/:id/test`
Cheap connectivity probe → `{ ok, message, version? }`. Never throws on a bad cluster; `ok: false` carries the API server's message.

#### `GET /api/v1/k8s/clusters/:id/health` · `POST` the same path
GET returns probe history newest-first (`limit`, default 1). POST runs a probe now and returns the snapshot: node counts, ready counts, pod phase counts, namespace count, kubelet versions, cpu/memory capacity + allocatable, API latency. A failed probe is **recorded**, not skipped.

#### `POST /api/v1/k8s/clusters/:id/sync`
Refresh `k8s_resource_cache` for this cluster now → `{ clusterId, kinds: [{ kind, count, error? }], upserted, removed }`.

#### `GET /api/v1/k8s/adoptable`
What can still be imported. `targets` (every `deploy_targets` row of type `kubernetes`, each annotated with `clusterId` when already imported) is always returned; `cloud` is populated only when `cloudAccountId` is given, because enumerating costs a provider API call. `region` narrows EKS. Non-aws/digitalocean accounts → `400 provider_unsupported`.

#### `GET /api/v1/k8s/clusters/:id/overview`
Namespace rollup: `{ items: [{ name, phase, createdAt, labels, pods, unhealthy, deployments }] }`. Two list calls, not one per namespace.

#### `GET /api/v1/k8s/clusters/:id/resources/:kind`
List one kind. **Query:** `namespace` (omit for all namespaces; `400 kind_not_namespaced` on a cluster-scoped kind), `labelSelector`, `fieldSelector`, `limit` (1–2000, default 500). **Response:** `{ kind, namespaced, items }`.

#### `GET /api/v1/k8s/clusters/:id/resources/:kind/:name` · `…/:kind/:namespace/:name`
Read one object → `{ summary, object }`. The two-segment form is for cluster-scoped kinds. **Secret values are redacted server-side** — `data` values come back as `**redacted**` and keys are preserved.

#### `GET /api/v1/k8s/clusters/:id/owners/:kind/:namespace/:name`
Owner-reference chain upward (Pod → ReplicaSet → Deployment), bounded to 5 hops → `{ items }`.

#### `GET /api/v1/k8s/clusters/:id/logs`
Pod logs. **Query:** `namespace`, `pod` (both required), `container` (defaults to the first container in the spec), `previous` (bool — the crashloop case), `tailLines` (1–5000, default 500), `sinceSeconds`, `timestamps`. **Response:** `{ container, logs }`, capped at `K8S_LOG_MAX_BYTES`.

#### `GET /api/v1/k8s/clusters/:id/events`
Events, newest first. **Query:** `namespace`, `name` + `kind` (narrow to one object via `involvedObject.*`), `limit` (1–500, default 100).

#### `GET /api/v1/k8s/clusters/:id/metrics/nodes` · `…/metrics/pods`
`metrics.k8s.io` proxy. Never persisted (PLAN_5_IMPLT §8). A cluster without metrics-server returns `{ available: false, items: [], reason }` — a missing optional API is not an error.

#### `GET /api/v1/k8s/clusters/:id/custom`
Dynamic CRD listing. **Query:** `group`, `version`, `plural` (required), `namespace`, `limit`.

#### `GET /api/v1/k8s/clusters/:id/cached/:kind`
Last known shape from `k8s_resource_cache`, each row carrying `cachedAt` — what the UI renders while a cluster is unreachable. The API server remains the source of truth.

#### `GET /api/v1/k8s/clusters/:id/stream`
SSE on channel `k8s:cluster:<id>` via the standard ticket flow (`POST /realtime/ticket`). Event `k8s.cache.synced` fires once per poll pass with `{ clusterId, upserted, removed, kinds, at }` — it says the cluster changed, not what changed.

**Background jobs** (queue `k8s-sync`, worker role `k8s`): `health` every `K8S_HEALTH_INTERVAL_SECONDS` (default 60) and `cache` every `K8S_SYNC_INTERVAL_SECONDS` (default 120), both fleet-wide walks. K1 is poll-first by design — informers on 100+ clusters from one process are deferred to a dedicated worker.

### Kubernetes — Operations & Access (PLAN_5 K2)

Mutating verbs, their log, the additive RBAC that gates them, and the two WebSocket session kinds. Same `/api/v1/k8s` prefix.

**Verbs:** `restart` · `scale` · `rollout-undo` · `delete` · `cordon` · `uncordon` · `drain` · `trigger-cronjob` · `edit-configmap`. `rollout status` is deliberately NOT a verb — it mutates nothing and a UI polls it, so logging it would bury the rows that matter; it is `GET /rollout`.

**Two gates, both must pass:**

1. Workspace role — `requireRole('editor')` + `write:k8s` on every ops route. A viewer never reaches the second gate.
2. `k8s_role_bindings` — owners and admins pass automatically (they can edit the bindings table and rotate the cluster credential, so a fence they control is not a fence). **Everyone else needs a matching binding: no binding means no operations.** A binding matches when its `clusterId` is null or equal, its `namespacePattern` matches (exact or single-`*` glob), and its `verbs` contains the verb or `*`. Bindings only ever narrow — they cannot promote a viewer.

**Every verb is recorded twice, on success and on failure:** a `k8s_operations` row (who, verb, kind/ns/name, params, result, duration, ip, and the binding that allowed it) and a `writeAudit()` entry under action `k8s.<verb>`. There is no path that mutates a cluster and leaves no trace.

**Not a deploy path.** Setting an image, promote and release rollback stay with `deployments` and its `kubernetes` driver. `rollout-undo` here is the kubectl operation — step a Deployment's pod template back to a previous ReplicaSet.

#### `POST /api/v1/k8s/clusters/:id/ops/:verb`
Run one verb. The path selects the body parser, so a `scale` body can never be read as a `drain` body.
- **Auth:** editor + `write:k8s`, **and** the binding check above
- **Bodies:**
  - `restart` — `{ kind, namespace, name }` (deployments | statefulsets | daemonsets). Patches `kubectl.kubernetes.io/restartedAt`, the same annotation kubectl writes, so both tools see one history.
  - `scale` — `{ kind, namespace, name, replicas }` (deployments | statefulsets | replicasets). Result carries `previousReplicas` — what you need to undo a 3am scale-to-zero.
  - `rollout-undo` — `{ namespace, name, toRevision? }`. `409 no_rollout_history` when there is nothing to go back to.
  - `delete` — `{ kind, namespace, name, gracePeriodSeconds? }`. Generic across every registry kind.
  - `cordon` / `uncordon` — `{ name }`.
  - `drain` — `{ name, gracePeriodSeconds?, ignoreDaemonSets?, deleteEmptyDirData?, maxPods? }`. Cordons, then **evicts** (not deletes), so PodDisruptionBudgets are honoured. Mirror pods, DaemonSet pods and terminated pods are skipped; pods with `emptyDir` data are skipped unless `deleteEmptyDirData`. A blocked eviction fails the whole operation with `409 drain_blocked` and the per-pod reasons in `details` — reporting success while the node still hosts pods would be the operator's cue to power it off.
  - `trigger-cronjob` — `{ namespace, name }`. Creates a Job from the template with `cronjob.kubernetes.io/instantiate: manual`.
  - `edit-configmap` — `{ namespace, name, data, replace? }`. Result lists key names only — a ConfigMap holds connection strings often enough that logging values would make the operations log a secret store.
- **Response:** `201 { operation, result }`
- **Errors:** `400 verb_kind_mismatch`, `400 unknown_verb`, `403` from the binding gate, `400 k8s_operation_failed` (carries `operationId` — the failure is logged too)

#### `GET /api/v1/k8s/clusters/:id/rollout`
`kubectl rollout status`, read-only and unlogged. **Query:** `kind` (`deployments`|`statefulsets`|`daemonsets`, default deployments), `namespace`, `name`. Returns `{ complete, desired, ready, updated, … }`.

#### `GET /api/v1/k8s/operations`
The operations log. **Query:** `clusterId`, `verb`, `namespace`, `status` (`ok`|`failed`), `limit` (1–200, default 50). Newest first.

#### `GET|POST /api/v1/k8s/rbac/bindings` · `PATCH|DELETE /api/v1/k8s/rbac/bindings/:bindingId`
Binding CRUD. Reads are viewer; **writes are admin** — a grant you can write yourself is not a permission system. POST body: `{ subjectType?, subjectId, clusterId?, namespacePattern?, verbs, description? }`. `clusterId: null` applies to every cluster; a cluster-filtered list also returns the workspace-wide bindings, because they apply there too.

#### `POST /api/v1/k8s/clusters/:id/exec`
Mints a single-use, expiry-bounded session plus a hub ticket — the same shape as the node terminal.
- **Auth:** **admin** + `write:k8s` for both modes. A pod shell is unconstrained by the verb allowlist, so it is not an editor-grade capability.
- **Body:** `{ mode: "exec" | "kubectl", namespace, pod?, container?, command?, record?, cols?, rows? }`. `exec` requires `namespace` + `pod`, and the pod is read first so a typo fails here with a reason rather than at the socket with a close code.
- **Response:** `201 { sessionId, mode, sessionToken, wsUrl, expiresAt }`

#### `WS /ws/k8s-exec?session=<sessionId>&token=<sessionToken>`
Not under `/api/v1` — mounted on the HTTP upgrade handler alongside the node terminal and the agent channel.
- **Auth:** ticket must include channel `k8s-exec:<sessionId>`; the Redis session is single-use and consumed on connect. Close codes: `4401` invalid ticket / expired session, `4404` cluster unavailable.
- **Messages:** client sends `{ type: "stdin", data }` (raw text also accepted); server sends raw UTF-8 output. With `record: true` the transcript is uploaded to `k8s-sessions/<workspaceId>/<sessionId>.log` on close.
- **`exec` mode** — a real pod exec through the API server's exec subprotocol.
- **`kubectl` mode** — a server-side command **interpreter**, not a kubectl binary and not a shell-out to one. No binary on the plane, no kubeconfig on disk, and — the reason it is built this way — every command re-enters the same RBAC gate and operations log as the API routes. A real kubectl would bypass both. Cost: a finite command set. `help` prints it: `get`, `describe`, `logs`, `top nodes|pods`, `scale`, `rollout restart|undo|status`, `delete`, `cordon`, `uncordon`, `drain`, `ns`. `apply`/`edit`/`patch` are deliberately absent — a free-form write path would sidestep the verb allowlist that makes the log meaningful.

**Workflow action.** The `k8s` workflow action (`{ type: "k8s", targetId, operation, payload }`) threw `action_not_implemented` from plan 06 until these verbs existed; it now delegates into them. `targetId` resolves as either a `k8s_clusters` id **or** the id of an adopted `deploy_targets` row, so workflows written before K0 keep working. The actor is recorded as `workflow` and per-user bindings do not apply — a workflow is workspace-level automation, authored by someone who already had the right.

### Kubernetes — Fleet (PLAN_5 K3)

Same `/api/v1/k8s` prefix. **No table was added and no API server is called:** every route here reads `k8s_clusters`, `k8s_cluster_health` and `k8s_resource_cache`, which K0's probe and K1's poll already write. That is what makes one screen viable at 100+ clusters and what keeps the answer renderable while clusters are down — the cost is that every number is as fresh as the last poll, which is why `seenAt`/`checkedAt` is returned next to the data rather than hidden.

The one exception is `POST /k8s/fleet/bulk`, whose job is to act.

#### `GET /api/v1/k8s/fleet`
Whole-fleet rollup. Auth: viewer + `read:k8s`. Returns:
- `clusters` — `{ total, connected, degraded, error, unknown, stale[] }`. `stale` lists clusters whose newest health snapshot is older than 3× `K8S_HEALTH_INTERVAL_SECONDS`; their numbers are still summed but the staleness is stated rather than implied.
- `nodes`, `pods`, `namespaces`, `capacity` — sums across the newest health snapshot per cluster.
- `versions` — server version distribution `[{ version, clusters, clusterIds }]`, the "how far behind is the fleet" answer.
- `versionSkew` — clusters running more than one kubelet **minor** version.
- `providers`, `connections` — provider/distribution split and how each cluster's credential is reached.
- `cache` — `{ kinds: [{ kind, objects, clusters }], objects, oldestSeenAt, newestSeenAt }`; the freshness of everything below.
- `problems` — `{ total, byCluster[], items[] }` over the unhealthy status vocabulary (`GET /k8s/meta` → `unhealthyStatuses`). Object status is free text, so the vocabulary is a list of words that mean broken and anything unrecognized counts as fine — a false "everything is on fire" is worse than one missing row.

#### `GET /api/v1/k8s/search`
Cross-cluster object search over `k8s_resource_cache`. Auth: viewer + `read:k8s`.
- **Query:** `q` (name substring), `kind` (repeatable), `clusterId` (repeatable), `namespace` (exact or single-`*` glob), `status` (exact status word), `labelSelector` (`app=web,tier=frontend`; a bare `key` matches on presence), `unhealthy` (bool), `limit` (1–500, default 100), `offset`
- **Response:** `{ items: [{ clusterId, clusterName, kind, apiVersion, namespace, name, status, labels, summary, seenAt }], total, limit, offset }`
- **Notes:** only the cached kinds are searchable (`GET /k8s/meta` → `cachedKinds`). Every hit carries `seenAt` so the age of the answer is visible; the API server remains the source of truth.

#### `GET /api/v1/k8s/compare`
Side-by-side cluster facts. **Query:** `clusterId` repeated 2–8 times. Auth: viewer + `read:k8s`.
- **Response:** `{ clusters: [ClusterFacts], differences: [{ field, values: { [clusterId]: string } }] }`
- `ClusterFacts` carries version, distribution/provider/region, node + pod + namespace counts, capacity, kubelet versions, `nodePools` (derived from cached node labels — `eks.amazonaws.com/nodegroup`, `doks.digitalocean.com/node-pool`, `cloud.google.com/gke-nodepool`, `agentpool`, plus instance type — so it works for on-prem clusters with no provider API to ask), cached object counts per kind, labels, and both freshness stamps.
- `differences` lists only the fields that actually differ. With eight clusters on screen, that is the difference between a comparison and a reading test.
- **Errors:** `400 compare_needs_two`, `400 compare_too_many`, `404 cluster`

#### `POST /api/v1/k8s/fleet/bulk`
The bulk primitive — one action, N clusters, one outcome row each. Auth: editor + `write:k8s`, **and** the K2 binding check re-runs per cluster for the `op` action. A bulk call is not a way around RBAC; it is the same gate applied N times, and a cluster the caller may not touch comes back as a refused row instead of failing the whole request.
- **Body:** `{ target, action, dryRun?, maxClusters? }`
  - `target` — `{ clusterIds: uuid[] }` **or** `{ filter: { status?, provider?, distribution?, q?, labelSelector? } }`. Ids answer "these ones"; a filter answers "everything that looks like this" and stays correct as the fleet grows.
  - `action` — union on `type`: `{type:'sync'}` (refresh the resource cache), `{type:'probe'}` (health probe), `{type:'op', op}` where `op` is any K2 operation body.
  - `dryRun` (default false) — resolve the selection and return it without acting.
  - `maxClusters` (1–200, default 50) — a **blast-radius assertion**, not a rate limit: a filter that quietly grew between the preview and the click fails with `400 bulk_too_broad` instead of acting on clusters nobody looked at.
- **Response:** `{ action, requested, succeeded, failed, dryRun, clusters: [{id,name,status}], results: [{ clusterId, name, ok, result?, error? }] }`
- **Notes:** fan-out is bounded (5 concurrent) and a failure is a result, not an exception — "restart this on 40 clusters" must not stop at cluster 7 because cluster 7 is unreachable. Each `op` still writes its own `k8s_operations` row and `writeAudit()` entry; the bulk request writes one additional `k8s.bulk_<action>` audit entry.
- **Errors:** `400 bulk_empty`, `400 bulk_too_broad`, `404 cluster`

#### Kubernetes-native alert rule types
New **rule kinds in the existing alerts module**, not a new engine: the alert state machine, for-duration window, escalation and notifications are unchanged. A rule uses them via the standard condition shape with `query.kind: "k8s"`, and carries **no `sourceId`** (like `metric`, it reads state the platform collected itself).

```
condition: {
  query: { kind: "k8s", check, clusterId?, namespace?, labelSelector?, minRestarts?, statuses?, withinDays?, minVersion? },
  operator, threshold, forDuration?, evaluateEvery
}
```

Every check collapses to a **count of offending objects**, so `> 0` reads as "any" for all of them. `clusterId` omitted means every cluster in the workspace; `namespace` accepts a single-`*` glob.

| `check` | Counts | Source |
|---|---|---|
| `cluster-unreachable` | clusters in `error` **or** with no health probe in 3× the probe interval | health |
| `node-not-ready` | not-ready nodes | health |
| `crashloop` | pods in `CrashLoopBackOff` | cache |
| `pod-status` | pods showing one of `statuses` now, evicted with that reason, or whose container **last died** of one (default `ImagePullBackOff`, `ErrImagePull`, `InvalidImageName`, `CreateContainerConfigError`, `OOMKilled`, `Evicted`) | cache |
| `pod-restarts` | pods whose **cumulative** restarts ≥ `minRestarts` (default 5) | cache |
| `pods-pending` | pods stuck `Pending` | cache |
| `replicas-unavailable` | deployments/statefulsets/daemonsets with ready < desired | cache |
| `pvc-unbound` | PVCs not `Bound` | cache |
| `cert-expiry` | cert-manager `Certificates` whose `status.notAfter` is inside `withinDays` (default 14) | live |
| `version-below` | clusters whose server version is under `minVersion` (required), or unknown | registry |

Naming is literal about what is measured. `pod-restarts` is not a rate — the resource cache holds one sample, not a series. `pod-status` reads three places because the kubelet reports in three: the pod's status word, the pod's own `reason` (an eviction has no container status), and each container's last termination — the only place an `OOMKilled` survives once the container has restarted. It is not a rate either: a pod is counted until it is replaced. `Error` is not in the default list, since against a last termination it would count every pod that ever exited non-zero and came back. `pvc-unbound` is not fill level — that needs kubelet volume stats the platform does not collect yet (K7). `version-below` is the EOL check expressed as a floor the fleet must meet, rather than a hardcoded EOL calendar that goes stale.

**Staleness rule.** A cluster whose snapshot is older than 3× its interval is *excluded* from the other checks rather than counted as healthy — silence from a cluster is not evidence of health, and `cluster-unreachable` is the check that catches it. If nothing at all is fresh, the check throws; the evaluator records that as an eval error and keeps the rule's state, which is the right outcome for "I could not tell" and is not the same as "nothing is wrong". `cert-expiry` is the one live read (certificates are not a cached kind, and the alternative — parsing `kubernetes.io/tls` secret bodies — would pull private key material through the platform to answer a question about a date); a cluster without the CRD is skipped, and if no cluster has it the check throws.

**Default alert pack.** A check nobody wrote a rule for watches nothing, so the first cluster a workspace registers brings seven rules with it: `cluster-unreachable` and `node-not-ready` (critical), `crashloop`, `pod-status`, `pods-pending`, `replicas-unavailable` and `pvc-unbound` (warning). Each is `> 0`, evaluated every `1m`, with a `forDuration` of 2–10 minutes so a normal rollout does not page. They are ordinary `alert_rules` rows labelled `{ pack: "k8s-default", check }` — editable, silenceable and deletable like any other.

- **Workspace-wide.** No pack rule names a `clusterId`, so later clusters are covered by the rules the first one brought, and a rule the operator deleted is not put back by registering another cluster.
- **No channels.** A firing pack rule opens an alert and notifies nobody until a channel is added to it.
- Left out: `pod-restarts` (cumulative — fires on every long-lived pod), `cert-expiry` (errors without cert-manager) and `version-below` (needs a floor only the operator can choose).

#### `POST /api/v1/k8s/alert-pack`
Install the default pack by hand (admin) — for a workspace whose clusters predate it, or to restore a deleted rule. Adds only the checks that have no pack rule; a rule that was edited or disabled counts as present.
- **Response:** `{ created: [{ id, name, severity, labels }], skipped: [check] }`

#### Log and trace alert rule types

Two more **rule kinds in the existing alerts module** (PLAN_7 × alerts), on the k8s pattern above: no new engine, no new table, and no `sourceId` — they read `ibrahim-logs` / `ibrahim-traces`, which the platform collected itself.

```
condition: { query: { kind: "logs",   q?, filters?, agg, field?, window }, operator, threshold, forDuration?, evaluateEvery }
condition: { query: { kind: "traces", check, q?, filters?, service?, operation?, spanKind?, window }, … }
```

The `{ q, filters }` half is the **same structured shape** `POST /telemetry/logs/search` takes and is evaluated through the same `buildQuery()`, so a rule created from a log search evaluates the search the person was looking at. `workspaceId` is stamped by that function and is never read off the rule.

| `logs` `agg` | Value |
|---|---|
| `count` | matching documents in the window; **0 is a valid answer** — "the error lines stopped" and "nothing is logging" are both alertable, so unlike a metric agg this never throws on an empty window |
| `distinct` | ES `cardinality` of `field` (required) — approximate above ~40k values, and named for it |

| `traces` `check` | Value |
|---|---|
| `error-spans` | spans with `status: error` |
| `error-rate` | percent of matching spans that errored |
| `latency-p95` / `latency-p99` / `latency-avg` | `durationMs` statistic, in milliseconds |
| `span-count` | matching spans |
| `trace-count` | `cardinality` of `trace_id` |

Everything but `trace-count` is measured over **spans**, because a span is the document we store; a trace-level statistic needs a join Elasticsearch cannot do inside an evaluation, and the names say which one you get. `spanKind` exists because a client span is us calling someone else — a rule meaning "our service is failing" says `spanKind: "server"`, otherwise a noisy dependency fires it. A rate or a latency over an **empty** window throws (recorded as an eval error, state kept) rather than returning 0: a service that stopped serving entirely must not read as perfectly healthy.

Templates get a `telemetry.*` scope (`query`, `check`, `service`, `operation`, `field`, `window`, `link`) alongside the existing `metric.*`, empty on rules of the other kinds.

### Telemetry (PLAN_7 T0–T4)

Two surfaces with different auth models, deliberately kept apart.

**Ingest** is mounted under `/api/v1` on both processes (`POST /api/v1/telemetry/logs`, `/api/v1/otlp/v1/{logs,traces,metrics}`), so `OTEL_EXPORTER_OTLP_ENDPOINT=<plane url>/api/v1/otlp` is the entire client configuration. It runs as its own process (`npm run ingest`, `INGEST_PORT`, default `4318`) and is also registered inline on the API process while `INGEST_INLINE` is on (the dev/test default; set `INGEST_INLINE=1` in production when no proxy splits the two ingest paths off to the ingest port). A proxy that does split them must match `/api/v1/telemetry/logs` exactly — `/api/v1/telemetry/logs/*` is the read API. Auth is an **agent token** (stamps `workspaceId` + `nodeId`) or a **workspace API token carrying `ingest:telemetry`** (stamps `workspaceId`, `nodeId` null). Tenant fields present in a payload are discarded, never trusted.

**Reads** (`/telemetry/logs/*`, `/telemetry/traces/*`) and **collector config** are normal `/api/v1` workspace surfaces: `read` = `requireRole('viewer')` + `requireScope('read:infra')`, `write` = `requireRole('editor')` + `requireScope('write:infra')`. A node's collector config is node configuration, so it reuses the infra scopes rather than inventing one every existing infra token would lack.

**Discovered services** (`/telemetry/services*`, T4) are the exception: they carry the **observe** scopes (`read:observe` / `write:observe`), because a detected service is a monitoring fact and promotion writes the same `monitored_services` row that creating a service by hand writes.

#### `POST /telemetry/logs`
Plain log batch — the Fluent Bit `http` output and bring-your-own-shipper path.
- **Auth:** agent token or `ingest:telemetry` API token
- **Path params:** none
- **Query:** none
- **Body:** a JSON array, a single object, `{ records: [...] }`, or NDJSON (`application/x-ndjson`). `content-encoding: gzip`/`deflate` accepted. Per record: `body`|`message`|`log` for the line; `@timestamp`|`timestamp`|`time`|`date`; `severity`|`level`; `sourcePath`; `trace_id`/`span_id`; and the collector-stamped `ibr_source_id` / `ibr_service_name` / `ibr_environment` / `ibr_app_id` / `ibr_format`. Every other key survives into `attributes`.
- **Response:** `202` `{ accepted, dropped }`
- **Notes:** `429` + `Retry-After` when the `telemetry-ingest` queue is past `TELEMETRY_QUEUE_MAX` — the collector's on-disk buffer turns that into a delay, not a loss. Body cap `TELEMETRY_BODY_MAX_BYTES`.

#### `POST /v1/logs` · `POST /v1/traces` · `POST /v1/metrics`
OTLP/HTTP on the standard paths.
- **Auth:** agent token or `ingest:telemetry` API token
- **Path params:** none
- **Query:** none
- **Body:** OTLP **JSON** (`application/json`) or OTLP **protobuf** (`application/x-protobuf`) — `ExportLogsServiceRequest` / `ExportTraceServiceRequest` / `ExportMetricsServiceRequest`. Trace and span ids are read as hex or base64. `content-encoding: gzip`/`deflate` accepted for both.
- **Response:** JSON → `202` `{ accepted, dropped }`, plus `sampled` when the workspace's trace sampling left spans out (O3 — never counted as `dropped`). Protobuf → `200` `application/x-protobuf`, an `Export*ServiceResponse` that is empty unless records were shaped away, in which case `partial_success.rejected_{log_records,spans,data_points}` + `error_message` say how many.
- **Notes:** Mounted at `/api/v1/otlp/v1/<signal>` on both processes, and additionally at `/v1/<signal>` on the **ingest process root** so a dedicated ingest host is a complete `OTEL_EXPORTER_OTLP_ENDPOINT`. Protobuf is decoded (protobufjs over the vendored opentelemetry-proto v1.5.0) into the same object shape OTLP/JSON produces and handed to the same normalizers, so both encodings write identical documents. The credential is checked before the body is decoded; a body that is not a valid message is `400 invalid_protobuf`. Logs land in `ibrahim-logs`, spans in `ibrahim-traces`, and metric points are mapped onto the shipped `ibrahim-metrics` shape (`serviceId` = node id, or the reporting `service.name` for agentless senders) so every existing chart keeps working. A span missing either its trace id or its span id is dropped — nothing downstream could ever find it. `429` + `Retry-After` when shedding, for both encodings.

#### OTLP/gRPC — `opentelemetry.proto.collector.{logs,trace,metrics}.v1.*Service/Export`
- **Listener:** `INGEST_GRPC_PORT` (default `4317`) on the ingest process, and on the API process while `INGEST_INLINE` is on. `INGEST_GRPC_ENABLED=0` turns it off. Plaintext unless `INGEST_GRPC_TLS_CERT` + `INGEST_GRPC_TLS_KEY` are both set.
- **Auth:** `authorization: Bearer <agent token | ingest:telemetry API token>` metadata — resolved by the same function as the HTTP routes.
- **Response:** `Export*ServiceResponse`, with `partial_success` as above.
- **Status codes:** `UNAUTHENTICATED` bad/missing credential · `PERMISSION_DENIED` token without the scope · `INVALID_ARGUMENT` malformed message (not retried by exporters) · `UNAVAILABLE` queue saturated or a transient enqueue failure (retried) · `RESOURCE_EXHAUSTED` with a `google.rpc.RetryInfo` detail in `grpc-status-details-bin` when this workspace is over a rate limit or its daily quota (O2). Incoming gzip is accepted.

#### Ingest limits (DATADOG_IMPLT_2 O2) — applies to every ingest route above
- **429 codes:** `ingest_overloaded` (the platform queue is saturated) · `ingest_rate_limited` (this workspace + signal is over its records/s or bytes/s bucket; `Retry-After` is when the bucket refills enough) · `ingest_quota_exceeded` (this workspace's decoded bytes for the UTC day are used up; `Retry-After` runs to 00:00 UTC). The last two are returned only while `TELEMETRY_ENFORCE_LIMITS` is on; with it off the batch is admitted and counted as `would_refuse`.
- **Measured:** decoded (post-gzip) body bytes and shaped records. Limits come from `workspace_limits`, `null` columns falling back to `TELEMETRY_DEFAULT_BYTES_PER_DAY` / `_RECORDS_PER_SECOND` / `_BYTES_PER_SECOND` / `_METRIC_SERIES_PER_DAY` (0 = unlimited).
- **Attribute bounds:** at most `TELEMETRY_MAX_ATTRIBUTES` keys and `TELEMETRY_MAX_ATTRIBUTE_BYTES` per value on log attributes, span attributes and metric labels; everything cut is named in `attributes._truncated`.
- **Metrics:** labels matching a workspace drop rule are removed before the point is counted or stored.

#### `GET /telemetry/usage`
- **Auth:** session or token, viewer + `read:infra`
- **Query:** `days` 1–7 (default 1)
- **Response:** `200` `{ enforced, limits: { bytesPerDay, recordsPerSecond, bytesPerSecond, metricSeriesPerDay: { value | null, source: 'workspace' | 'default' }, logRetentionTier }, days: [{ day, bytes, signals: { logs|traces|metrics: { bytes, records } }, refused, wouldRefuse }] }` — `refused` / `wouldRefuse` are `{ <code>: { <signal>: count } }`. Newest day first.
- **Notes:** limits are read fresh (not the ingest process cache). There is deliberately no route to change them.

#### `GET /telemetry/cardinality`
- **Auth:** viewer + `read:infra`
- **Query:** `limit` 1–200 (default 50) metrics, ranked by estimated series
- **Response:** `200` `{ day, estimate, limit, exceeded, trackedMetrics, overflow, metrics: [{ metric, series, labels: [{ key, values, sample, suspect, reason: 'name' | 'values' | null, dropped }] }] }`
- **Notes:** HyperLogLog estimates for the current UTC day (~1% error). `exceeded` is a warning only — nothing is dropped without a rule. `__overflow__` holds every metric name past `TELEMETRY_CARDINALITY_MAX_METRICS`.

#### `GET /telemetry/drop-labels` · `PUT /telemetry/drop-labels`
- **Auth:** GET viewer + `read:infra`; PUT **admin** + `write:infra`, audited as `telemetry.drop_labels.update`
- **Body (PUT):** `{ rules: [{ metric, label }] }` (≤ 200) — `metric` is a name or a `*` / `?` glob. Replaces the whole list; duplicates are collapsed.
- **Response:** `200` `{ rules }`
- **Notes:** applies to the next batch in this process and within `TELEMETRY_LIMITS_CACHE_MS` elsewhere; stored documents are not rewritten.

#### `GET /telemetry/retention`
- **Auth:** viewer + `read:infra`
- **Response:** `200` `{ reachable, esVersion, supported, minVersion, signals: [{ signal: 'logs'|'traces'|'metrics'|'events', stream, configured: '30d' | null, applied: { exists, managed, retention } }], tiers: [{ tier, stream, applied }], logs: { tier, tierUnknown, stream, configured } }`
- **Notes:** DATADOG_IMPLT_2 O3. `configured` is the env (`TELEMETRY_RETENTION_*`, `EVENTS_RETENTION`; `null` = keep forever); `applied` is what Elasticsearch reports for the stream, because a retention that never reached a stream (ES < `minVersion`, or unreachable at boot) must not read as one that did. `logs` is where THIS workspace's logs are written: `ibrahim-logs-<tier>` from `workspace_limits.log_retention_tier`, or the default stream — with `tierUnknown: true` when the row names a tier `TELEMETRY_LOG_RETENTION_TIERS` does not define. Read-only: retention is operator configuration.

#### `GET /telemetry/sampling` · `PUT /telemetry/sampling`
- **Auth:** GET viewer + `read:infra`; PUT **admin** + `write:infra`, audited as `telemetry.sampling.update`
- **Body (PUT):** `{ tracePercent: number 0–100 | null }` — `null` removes the policy
- **Response:** `200` `{ traces: { percent: number | null, updatedAt } }`
- **Notes:** applies only to spans sent with a workspace token (no agent). A trace is kept when a hash of its trace id falls under `percent`, so every span of a kept trace is kept; spans with `status: error` are always kept. Kept spans carry `attributes.sample_rate`. The plane does not buffer, so it cannot keep a trace because one span was slow — agent hosts do that in their collector (`otlp.sampling` on the collector config). Reaches other ingest processes within `TELEMETRY_LIMITS_CACHE_MS`.

#### `GET /healthz` · `GET /readyz` (ingest process only)
- **Auth:** public
- **Response:** `/readyz` → `{ ready, checks: { db, queueDepth, saturated } }`
- **Notes:** liveness is independent of Elasticsearch on purpose — ingest stays healthy through an ES outage by design, and a saturated queue means shed-and-retry, not "restart me".

#### `GET /api/v1/infra/agent/telemetry-config`
Desired state for this host's data plane, rendered.
- **Auth:** agent token (Bearer)
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ version, hash, sources, otlp, resource, files, configDir, stateDir }` — `files` is filename → contents (`fluent-bit.conf`, `otelcol.yaml`)
- **Notes:** a node with no config gets `version: 0` and `files: {}` rather than a 404 — "nothing to collect" is a legitimate desired state. The agent acts only when `hash` differs from what it last applied, so a steady-state fleet costs one cheap read per node per interval. Config is rendered server-side so the agent holds no config language and the UI can show exactly what will run. The agent token appears only as `${IBRAHIM_AGENT_TOKEN}` / `${env:IBRAHIM_AGENT_TOKEN}`, expanded from the child process environment.

#### Telemetry query guard (DATADOG_IMPLT_2 O7)

Every read under `/telemetry/{logs,traces,events}` passes the guard:
- **Range:** `…/search`, `…/histogram`, `…/facets` and `POST /telemetry/traces/search` require `from` (ES date math like `now-1h`, or an ISO instant; `to` defaults to now). 400 `time_range_required` when absent, `time_range_too_wide` when `to − from` exceeds `TELEMETRY_QUERY_MAX_RANGE_LOGS` / `_TRACES` (7d) / `_EVENTS` (90d), `invalid_time_range` when unparseable or reversed — `details.maxRange` names the ceiling. `GET /telemetry/traces/service-edges` checks a range only when given.
- **Concurrency:** at most `TELEMETRY_QUERY_CONCURRENCY` (8) reads per workspace at once → 429 `query_concurrency` with `Retry-After: 1`.
- **Timeout:** `TELEMETRY_QUERY_TIMEOUT_MS` (30 s) per Elasticsearch read; a partial answer carries `timedOut: true`, no answer is 504 `query_timeout`.

#### `POST /api/v1/telemetry/logs/arrival` · `POST /api/v1/telemetry/traces/arrival`
"Has anything matching arrived since `from`?" — the onboarding probe.
- **Auth:** viewer + `read:infra`
- **Body:** `from` (required), `filters` (optional, as search)
- **Response:** `{ received: boolean }`
- **Notes:** stops at the first match (`terminate_after: 1`), so it is exempt from the range ceiling.

#### `POST /api/v1/telemetry/events/search` · `…/events/histogram` · `…/events/facets` · `GET …/events/fields`
The workspace's `ibrahim-events`: alerts, deployments, audit entries (`audit.*`) and agent lifecycle events.
- **Auth:** viewer + `read:infra`
- **Body:** as the log read API (`q`, `filters`, `sorts`, `from` required, `to`, `offset`, `limit`; histogram adds `interval`, facets `size`). `q` searches `kind`, `resourceType`, `resourceId`, `actor`.
- **Response:** search `{ items: [{ id, source }], total, took, timedOut }` · histogram `{ items: [{ key, key_as_string, doc_count }], timedOut }` · facets `{ items: { kind, resourceType, actor }, timedOut }` · fields `{ items: [{ name, type, sampled? }] }` (`payload.*` sampled)
- **Agent event kinds** (`resourceType: node`, `resourceId` = node id): `node.agent_connected` · `node.agent_disconnected` (payload `via: socket|heartbeat|heartbeat_timeout`) · `node.host_reboot` (`bootedAt`, `previousBootAt`, `uptimeSeconds`) · `node.container_started` / `node.container_stopped` (`containerId`, `name`, `image`, `status`, `omitted?`) · `node.collector_config_applied` (`version`) · `node.collector_config_failed` (`version`, `collector`, `error`).

#### `POST /api/v1/telemetry/logs/search`
The log explorer's search. **Structured input, not Elasticsearch DSL** — the read API is the abstraction that would let a different store be swapped in behind it (D1), and a raw query body would have to prove it could not reach another tenant.
- **Auth:** read
- **Path params:** none
- **Query:** none
- **Body:** `q` string (query_string over `body` by default); `filters` (max 30) of `{ field, op, value? }` where op is `eq|neq|gt|gte|lt|lte|in|like|ilike|exists|missing`; `sorts` (max 5) of `{ field, direction }`; `from`/`to` (`now-1h` anchor or ISO); `offset` 0–10000; `limit` 1–500
- **Response:** `{ items: [{ id, source }], total, took }`
- **Notes:** `workspaceId` is added by the service layer and no route accepts an index name, so tenant scoping is not something a request can express. `total` is capped at 10 000 (`track_total_hits`) — an exact count past that costs a full scan for a number nobody reads precisely. An unparseable `q` is `400 invalid_query`, not zero hits: quietly returning nothing would read as "no such logs". Sorting on an `attributes.*` leaf is dropped (flattened subfields have no doc values).

#### `POST /api/v1/telemetry/logs/histogram`
- **Auth:** read
- **Body:** the search body plus `interval` (`30s` / `5m` / `1h` …)
- **Response:** `{ items: [{ key, key_as_string, doc_count }] }` — the shipped ES-proxy bucket shape, so the Discover histogram parser is the same code for both drivers

#### `GET /api/v1/telemetry/logs/fields`
- **Auth:** read
- **Response:** `{ items: [{ name, type, sampled? }] }`
- **Notes:** from the datastream MAPPING, so a field with no recent value is still filterable. `attributes` is `flattened` — its leaves are queryable but unmapped, so those are sampled from recent documents and flagged `sampled: true`.

#### `POST /api/v1/telemetry/logs/facets`
- **Auth:** read
- **Body:** the search body plus `size` 1–50 (default 10)
- **Response:** `{ items: { severity: [{ value, count }], "service.name": [...], "host.name": [...], "container.name": [...], "k8s.namespace.name": [...], nodeId: [...] } }`

#### `GET /api/v1/telemetry/logs/stream`
Live tail (SSE over the realtime hub, channel `telemetry-logs:{workspaceId}`).
- **Auth:** ticket (`POST /realtime/ticket`) — workspace membership
- **Events:** `log` frames carrying a trimmed document (`@timestamp`, `severity`, `body`, service/host/container, `trace_id`)
- **Notes:** a **sampled** copy published by the ingest worker, capped at `TELEMETRY_TAIL_MAX_PER_SECOND` per workspace. The tail is a view — the durable path is the queue, so a dropped tail line costs scrollback, never a searchable document.

#### `POST /api/v1/telemetry/traces/search`
- **Auth:** read
- **Body:** `q`; `filters`; `service`; `operation`; `minDurationMs`; `errorsOnly`; `from`/`to`; `offset` 0–1000; `limit` 1–100
- **Response:** `{ items: [{ traceId, rootService, rootOperation, startTime, durationMs, spanCount, errorCount, services }], total }`
- **Notes:** built as a `terms` aggregation on `trace_id` with a `top_hits` for the root span — fetching every span and grouping in memory is unbounded in exactly the situation you most want the list to work. `minDurationMs` and `errorsOnly` apply to the assembled TRACE, not to individual spans: a trace is slow or broken as a whole.

#### `GET /api/v1/telemetry/traces/operations`
- **Auth:** read
- **Query:** `service` (optional — scopes the operation list)
- **Response:** `{ services, operations }`

#### `GET /api/v1/telemetry/traces/service-edges`
Service map: `parent.service.name → child.service.name` with counts, error rate and p95.
- **Auth:** read
- **Query:** `from`, `to`, `sampleSize` 100–10000 (default 5000)
- **Response:** `{ nodes: [{ name, spanCount, errorCount, p95DurationMs }], edges: [{ source, target, count, errorCount, errorRate, p95DurationMs, avgDurationMs }], sampled, truncated }`
- **Notes:** Elasticsearch cannot join a span to its parent, so the join happens in memory over a bounded recent window. `sampled`/`truncated` report what was actually read rather than implying full coverage. Same-service parents are internal calls and are not edges — they would draw every service with a self-loop.

#### `GET /api/v1/telemetry/traces/:traceId`
- **Auth:** read
- **Response:** `{ traceId, startTime, endTime, durationMs, spanCount, errorCount, services, spans, truncated }` — `spans` is flattened depth-first with `depth` and `offsetMs` stamped for the waterfall
- **Notes:** 404 when no span in this workspace carries the id. A partial trace is normal: a span whose parent never arrived is reparented to the root and flagged `orphan: true` rather than dropped, and a cyclic parent chain is broken by a visit guard.

#### `GET /api/v1/telemetry/traces/:traceId/logs`
Correlated logs — the payoff of carrying `trace_id`/`span_id` on every log document (§4).
- **Auth:** read
- **Query:** `spanId` (optional — narrows to one span), `limit` 1–500 (default 200)
- **Response:** `{ items: [{ id, source }], total }`

#### `GET /api/v1/telemetry/collectors`
Every configured node in the workspace.
- **Auth:** read
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ items: [collector] }`

#### `GET /api/v1/telemetry/collectors/:nodeId`
- **Auth:** read
- **Path params:** `nodeId`
- **Query:** none
- **Body:** none
- **Response:** `{ nodeId, sources, otlp, resource, version, desiredHash, appliedVersion, appliedAt, status, lastError, collectors, reportedAt, updatedAt }` — `status` is `pending|applied|failed`, `collectors` is the last heartbeat report
- **Notes:** 404 for a node in another workspace (existence is not leaked). `version: 0` means no data plane has ever been configured for this host.

#### `PUT /api/v1/telemetry/collectors/:nodeId`
Replace the desired state.
- **Auth:** write
- **Path params:** `nodeId`
- **Query:** none
- **Body:** `sources` (max 50) of `{ id, kind: file|journald|docker|windows_event, path?, unit?, format, serviceName, environment, appId?, multiline? }`; `otlp` `{ enabled, grpcPort, httpPort, sampling? }` — `sampling` `{ enabled, percent 0–100, slowMs | null }` tail-samples traces in the host's collector (errors always kept, traces ≥ `slowMs` always kept, `percent` of the rest), refused with `otlp.enabled: false`, and rendered only when enabled and below 100% so an unset policy never moves the hash (DATADOG_IMPLT_2 O3); `resource` record of static attributes
- **Response:** the collector row
- **Notes:** full replace, not a patch — the desired state IS the document. `400 duplicate_source_id` on repeated ids. A write whose **rendered output** is unchanged keeps the current version and status, so re-saving the same form does not restart the host's collectors. Audit-logged (`telemetry.collectors_update`).

#### `GET /api/v1/telemetry/collectors/:nodeId/rendered`
The generated collector files, exactly as the agent will write them.
- **Auth:** read
- **Path params:** `nodeId`
- **Query:** none
- **Body:** none
- **Response:** `{ version, hash, files }`
- **Notes:** safe to show verbatim — the token is an environment reference, not a value.

#### `POST /api/v1/telemetry/collectors/:nodeId/apply`
Ask the host to reconcile now rather than on its next heartbeat.
- **Auth:** write
- **Path params:** `nodeId`
- **Query:** none
- **Body:** none
- **Response:** `202` `{ commandId, version }`
- **Notes:** issues a signed `telemetry-apply` command, allowlisted per node like every other action (`403` without it). This is a latency optimisation — the config still arrives on the next heartbeat either way. The command carries version + hash only; the agent re-fetches the config over its own authenticated channel rather than trusting a config that arrived inside a command.

#### `GET /api/v1/telemetry/ingest`
Where an application with no agent beside it sends OTLP (PLAN_7 T6).
- **Auth:** read
- **Query:** none
- **Body:** none
- **Response:** `{ url, scope, endpoints: { traces, logs, metrics, rawLogs } }`
- **Notes:** the browser cannot derive this. Ingest is its own entrypoint (`src/ingest.ts`, decision D5) and in a split deployment it is a different origin from the API the UI talks to, so `TELEMETRY_INGEST_URL` is read back from the plane. No secret is returned — the endpoint is public by nature and `scope` only names the API-token scope (`ingest:telemetry`) a direct exporter must be minted with through `POST /api-tokens`.

#### `GET /api/v1/telemetry/services`
Services discovered from the telemetry they emit, whether or not anyone registered them (PLAN_7 T4).
- **Auth:** `read:observe`
- **Query:** `status` (`all` | `monitored` | `unmonitored`, default `all`), `staleAfterHours` (0 disables)
- **Response:** `{ items: [{ id, name, environment, signals: { logs?, traces?, metrics? }, nodeIds, nodeCount, firstSeenAt, lastSeenAt, monitoredServiceId }] }`
- **Notes:** `signals` carries a last-seen timestamp per signal rather than a boolean — a service that stopped sending traces an hour ago is a different fact from one that never sent any. The rows are written by a Redis-window flush every `TELEMETRY_DISCOVERY_INTERVAL_MS` (default 30s), never one write per document. Capped at 500 rows per workspace; past the cap existing rows keep refreshing and new names are dropped with a warning rather than growing the table with request volume.

#### `POST /api/v1/telemetry/services/:id/monitor`
Promote a detected service into `monitored_services` on the `telemetry` scrape type.
- **Auth:** `write:observe`
- **Body:** all optional — `{ name, team, intervalSeconds, slo, mapping }`
- **Response:** `201` `{ serviceId, detected }`
- **Notes:** with an empty body the mapping is derived from the signals the service actually emits: traced services map `requests`/`errors`/`latency` off spans, logs-only services map them off log volume (a traces default would write no `requests` points and the uptime denominator would read the silence as downtime). Those reserved keys are deliberate — `getSummary` and `computeStatus` read them by name, so SLO status works on a service nobody configured. A second promotion is `409`; an unparseable mapping expression is `400`. Everything downstream (scraper worker, SLO evaluation, panels, dashboards, alerts) then works with no further change.

#### `DELETE /api/v1/telemetry/services/:id`
Forget a detection.
- **Auth:** `write:observe`
- **Response:** `204`
- **Notes:** the row is a rollup of observation, not a registration — a service that keeps sending reappears at the next flush.

#### The `telemetry` scrape type (observe)
`POST /api/v1/services` and `PATCH /api/v1/services/:id` accept a fifth scrape variant beside `http` · `prometheus` · `promql` · `elasticsearch`:

```jsonc
{ "type": "telemetry",
  "service": "payment-service",     // service.name as it appears on our documents
  "environment": "production",      // omit to watch every environment
  "intervalSeconds": 60,            // minimum 15
  "mapping": {
    "errors":  { "from": "logs",    "expr": "count(severity>=ERROR)" },
    "latency": { "from": "traces",  "expr": "p95(durationMs)" },
    "cpu":     { "from": "metrics", "expr": "avg(system.cpu.utilization)" }
  } }
```

`expr` is a deliberately tiny language, validated at write time so a typo is a `400` rather than an empty chart an hour later: `count()` · `count(<pred>)` · `rate(<pred>)` (percent of documents matching) · `avg|sum|min|max|last|p50|p95|p99(<field>)`. On `from: "metrics"` the argument names a metric and `rate()` is rejected. Predicates are `field op value` with `>= > <= < == = !=`; `severity` comparisons expand to the set of levels that satisfy them (`severity>=ERROR` → `ERROR`, `FATAL`) because a lexical range on a keyword would answer a different question. A `rate()` over an empty window returns no point at all rather than 0 — silence is not evidence of health.

**`observe_env` was widened** (T4) from `production | staging` to `production | staging | development | other`, additively via `ALTER TYPE … ADD VALUE`. Telemetry environments are free text out of the collector config; unrecognised values map to `other` with the raw string still on the document, rather than being mislabelled as staging.

### Cloudflare (CLOUDFLARE C0–C2)

C0 is read-only; C1 adds DNS writes and the SSL read; C2 adds zone settings and cache purge. A Cloudflare "connection" is **not its own entity** — it is a
`cloud_accounts` row with `provider='cloudflare'`, `config.accountId` and a vault-held
`apiToken`. Create, update, delete, test and reveal therefore go through
`/cloud-accounts` (§14.2); the routes below are the Cloudflare-specific *surface* on
that credential. `:accountId` is a `cloud_accounts.id`; a row from another workspace is
a `404`, and a non-Cloudflare provider is a `400 wrong_provider`.

Guards: `viewer` + `read:infra`. The API token never appears in a request or a response.

Provider failures map to: `400 cloudflare_unauthorized` (401 upstream) ·
`403 cloudflare_scope_missing` (403 upstream — the token lacks a permission) ·
`404 cloudflare_not_found` · `429 cloudflare_rate_limited` (ours or Cloudflare's) ·
`502 cloudflare_unreachable`. The 401/403 split matters: a scoped token missing one
permission is a configuration problem, not an outage.

#### `GET /api/v1/cloudflare/accounts`

`{ items: [{ id, name, cfAccountId, status, statusMessage, lastCheckedAt, createdAt }] }`.
Thin by design — it drives a nav gate and an account picker, so it does no vault lookup
per row.

#### `GET /api/v1/cloudflare/accounts/:accountId/verify`

Query: `zoneId?` · `refresh?`. Returns the capability matrix.

Cloudflare has **no scope introspection for scoped API tokens** (`/user/tokens/verify`
reports liveness only), so each capability is *measured* with one cheap read:

```jsonc
{
  "accountId": "…", "cfAccountId": "acct-123", "accountName": "Test Account",
  "tokenValid": true, "tokenStatus": "active", "tokenError": null,
  "zoneCount": 3, "probedZoneId": "zone-1",
  "probes": {
    "account":      { "state": "ok",      "permission": "Account Settings:Read", "label": "…", "message": null },
    "dns":          { "state": "denied",  "permission": "DNS:Read (DNS:Edit to change records)", "…": "…" },
    "analytics":    { "state": "unknown", "…": "…" }
  },
  "checkedAt": "2026-08-20T…"
}
```

`state` is `ok | denied | error | unknown`. `denied` names the Cloudflare permission to
grant. `unknown` is honest, not a placeholder: writes cannot be probed without writing,
zone-scoped probes need `zoneId`, and capabilities whose phase has not shipped are not
probed at all. A dead token short-circuits every probe.

Side effect: refreshes the cloud account's `status` / `statusMessage` / `lastCheckedAt`,
so a bad token surfaces on `/cloud` and `/settings` without a second health model.

#### `GET /api/v1/cloudflare/accounts/:accountId/zones`

Query: `page` (1) · `perPage` (50, max 200) · `search` · `status` · `refresh`.
Returns `{ items, page, perPage, total, totalPages }` — Cloudflare's own page/per_page
paging passed through, **not** our cursor envelope, because this is a remote listing
rather than a page over our rows. Each item is a normalized zone: `id`, `name`,
`status`, `paused`, `type`, `plan`, `planId`, `nameServers`, `originalNameServers`,
`developmentMode`, `createdOn`, `activatedOn`, `modifiedOn`, `permissions`.

#### `GET /api/v1/cloudflare/accounts/:accountId/zones/:zoneId`

One normalized zone.

#### `GET /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/dns`

Query: `page` · `perPage` · `type` · `name` · `search` (Cloudflare matches name OR content) ·
`refresh`. Same page envelope as the zone list.

Each record: `id`, `type`, `name`, `content`, `ttl` (1 = automatic), `proxied`,
`proxiable`, `priority`, `comment`, `tags`, `createdOn`, `modifiedOn`, plus two fields
that are ours rather than Cloudflare's:

- `editable` — `false` for types this API will not write (SRV, CAA, TLSA… carry a
  structured `data` object instead of a string `content`). They still list, read-only,
  so the table never hides what a zone contains.
- `managedBy` — `{ appId, domainId, domain, acmeState }` when the shipped app-domain
  publisher created this record, else `null`. One join against our own tables per
  listing; no extra Cloudflare call.

#### `POST /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/dns`

`editor` + `write:infra`. Body: `type` (A · AAAA · CNAME · TXT · MX · NS), `name`,
`content`, `ttl?`, `proxied?`, `priority?` (MX), `comment?`. `201` with the record.

`ttl` is forced to `1` whenever `proxied` is true — Cloudflare rejects any other value
on a proxied record, and that is our problem to absorb, not the caller's.

#### `PATCH /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/dns/:recordId`

`editor` + `write:infra`. Any subset of the create fields, plus
`acknowledgeProxyBreaksAcme?`.

**Guard.** Setting `proxied: true` on a record with `managedBy` and a live `acmeState`
returns `409 record_managed_by_app`. Proxying makes Cloudflare terminate TLS, so the
ACME HTTP-01 challenge never reaches the origin and cert-manager's renewal fails weeks
later, silently — this is the same hazard the app-domain publisher documents when it
hardcodes `proxied: false`. Re-send with `acknowledgeProxyBreaksAcme: true` to proceed;
the acknowledgement is recorded in the audit row.

#### `DELETE /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/dns/:recordId`

`editor` + `write:infra`. `204`.

**Guard.** A record with `managedBy` returns `409 record_managed_by_app` and is **not**
overridable: deleting it would orphan `app_domains_ext.recordId`, leaving the app
believing its domain is still published. Remove the domain from the app instead.

All three writes are audited (`cloudflare.dns.create|update|delete`, with the zone and
the changed field names) and flush the account's read cache.

#### `GET /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/ssl`

The certificate picture, assembled from four Cloudflare endpoints that sit behind four
different token permissions. Every part is fetched tolerantly, so one denied sub-read
degrades that part instead of failing the request:

```jsonc
{
  "zoneId": "zone-1",
  "mode": "full",                 // null = not readable with this token
  "minTlsVersion": "1.2",
  "alwaysUseHttps": true,
  "universalSslEnabled": true,
  "certificatePacks": [ { "id": "…", "type": "universal", "status": "active",
                          "hosts": ["example.com"], "authority": "lets_encrypt",
                          "validityDays": 90, "expiresOn": "…", "daysToExpiry": 73 } ],
  "verification": [ { "hostname": "example.com", "status": "active", "method": "txt" } ],
  "unavailable": [ { "part": "certificates", "reason": "The API token is not permitted…" } ]
}
```

`null` means "not readable", never "none" — the difference is spelled out in
`unavailable` so the UI can name the missing permission instead of rendering an empty
list. Certificate packs are sorted soonest-expiry first.

#### `GET /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/settings`

`{ items: [...] }` — a **curated allow-list**, not everything Cloudflare returns. Each
item carries the platform's own metadata (`label`, `group` cache|performance|security,
`kind` toggle|enum|number, `help`, `options`/`allowedNumbers`, `securitySensitive`)
alongside Cloudflare's (`value`, `editable`, `modifiedOn`), plus:

- `readOnly: true` for rows shown but never written here — currently `security_header`
  (HSTS), whose value is a nested object;
- `timeRemaining` on `development_mode`, the seconds until it switches itself back off.

`editable: false` is Cloudflare's own per-setting plan gate and is surfaced as such.
Settings Cloudflare returns that are not on the allow-list (or that it no longer
supports, like `minify`) never appear.

#### `PATCH /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/settings`

`editor` + `write:infra`. Body `{ items: [{ id, value }], acknowledgeInsecure? }`.

Every item is validated against the allow-list **before** anything is written, so a typo
in the third item cannot leave the first two applied. Writes then go one setting at a
time, and the response reports both outcomes:

```jsonc
{ "applied": [{ "id": "brotli", "value": "off" }],
  "failed":  [{ "id": "early_hints", "message": "…not available on this plan" }] }
```

Status stays `200` — the request was valid; some of it did not land. A caller that treats
`failed: []` as the only success is the intended reading.

**Guard.** `ssl: off|flexible`, `min_tls_version: 1.0|1.1`, `always_use_https: off`,
`security_level: off|essentially_off` and `browser_check: off` return
`409 setting_weakens_security` unless `acknowledgeInsecure: true`. Nothing looks broken
after these changes — Flexible SSL even keeps the browser padlock while leaving the
Cloudflare→origin hop in plaintext — which is why they are not a silent PATCH. The
acknowledgement is recorded in the audit row.

#### `POST /api/v1/cloudflare/accounts/:accountId/zones/:zoneId/purge`

`editor` + `write:infra`. Body `{ scope, values?, confirmPurgeEverything? }` where scope
is `everything | files | hosts | tags | prefixes`. Returns `{ scope, count, message }`.

- `everything` requires `confirmPurgeEverything: true`. It drops every cached object at
  once, so every subsequent request hits the origin until the cache refills — on a busy
  zone that is a traffic spike, not a no-op.
- `files` needs absolute URLs (`400 purge_invalid_url` otherwise — Cloudflare would
  silently purge nothing for a relative path).
- `tags` and `prefixes` are Enterprise. The zone's plan is checked **first**, so a Free
  zone gets `400 purge_requires_enterprise` naming the plan rather than spending a call
  on a guaranteed 403.
- At most 30 entries per call, per Cloudflare's own cap.

Audited with the scope, the count and the values, because a purge audit that does not say
what was purged cannot answer "why did the origin spike at 14:02". Cloudflare meters
purges separately from the general API budget (~1000/zone/day), so failures here are
surfaced verbatim rather than retried.

**Caching and budget.** Reads are cached in Redis by `(cloud account id, path)` for
`CLOUDFLARE_CACHE_TTL_MS`; the cache key never contains token material. A per-account
counter caps us at `CLOUDFLARE_RATE_LIMIT` requests / 5 min — below Cloudflare's own
1200/5min per token, because the shipped app-domain DNS publish path shares that token
and must not be throttled by a UI sweep. Redis being unavailable degrades both to
pass-through rather than failing the read.

### Health & Ops

Mounted at ROOT (no `/api/v1` prefix). All public — no auth, no workspace header.

#### `GET /healthz`
Liveness probe.
- **Auth:** public
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ ok: true }`

#### `GET /readyz`
Readiness probe — checks DB, Redis, queue, and event store.
- **Auth:** public
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** `{ ready, checks: { db, redis, queue, eventStore } }` — `200` when ready, `503` otherwise
- **Notes:** Readiness requires DB + Redis (queue mirrors Redis). Event store being down is reported but does NOT fail readiness (degraded-mode tolerant).

#### `GET /metrics`
Prometheus metrics exposition.
- **Auth:** public
- **Path params:** none
- **Query:** none
- **Body:** none
- **Response:** Prometheus text format (`register.contentType`), default Node process metrics

---

## Kubernetes — workload insights, cost, capacity forecast, ownership (docs/KUBE.md phase 5)

Migration `0095` (`k8s_workload_owners` · `k8s_capacity_daily` · `k8s_cost_rates`). Code: `src/modules/k8s/{insights,cost,capacity,ownership,insights-routes}.ts`; tests `test/k8s-insights.test.ts` (pure) · `test/k8s-insights-routes.test.ts`.

#### `GET /api/v1/k8s/clusters/:id/workload-insights`
- **Auth:** viewer + `read:k8s` · **Query:** `namespace?`
- **Response:** `{ clusterId, namespace, workloads: WorkloadInsight[], unread: [{what, error}], generatedAt }`. Per workload (Deployment · StatefulSet · DaemonSet · CronJob · standalone Job): `application` (pods' `ibrahim.io/app-id` label → workspace-scoped `applications` row), `release.current/previous` (platform `deployments` for the app's service + environment slot, joined to the release's `scan_summary` counts; `healthy` is "what runs now"), `ci` (latest `pipeline_runs` of the app's project), `loadTest` (latest run of a test whose `definition.watch.appId` is the app), `security` (open `pentest_findings` on `application_environment` targets of the app), `traffic` (last 15 min of SERVER/CONSUMER spans in `ibrahim-traces*` by `k8s.pod.name`, falling back to `appId`; `requestsPerMinute` + `errorRatePct` sum across pods, `p95Ms` is the slowest copy's — a p95 does not sum), `logs.errorLines` (ERROR/FATAL in `ibrahim-logs*` by pod), `owner` (see below) and `changes` (24h: platform deploys, the newest ReplicaSet, `k8s_operations` on the object, `SuccessfulRescale`/`ScalingReplicaSet` events, the latest build — newest first, 12 max).
- **Notes:** every join is best-effort; a failed source is listed in `unread` and its field is `null` — "not known", never "none".

#### `GET /api/v1/k8s/clusters/:id/cost`
- **Auth:** viewer + `read:k8s`
- **Response:** `{ currency, basis: { prices: rate|list_price|mixed|none, allocation, catalog }, rate, totalMonthly, allocatedMonthly, idleMonthly, pools[], namespaces[], workloads[≤200], unpriced: [{node, pool, reason}], podsUnpriced, unread, podsTruncated }`.
- **Notes:** requests-based allocation — each node's hourly price is split ½ CPU · ½ memory and a pod pays `½·cpuReq/cpuAlloc + ½·memReq/memAlloc` of it; the remainder is pool idle. Price order: the cluster's `k8s_cost_rates` row (prices every node) → the Vantage catalogue (aws→ec2, azure, gcp; on-demand, or spot for a spot node) → unpriced. An unpriced node's pods are excluded from the totals and counted in `podsUnpriced`, never priced at zero. Pods map to workloads via `pod-template-hash` (ReplicaSet → Deployment) with no extra list call. 730 h/month.

#### `GET|PUT|DELETE /api/v1/k8s/clusters/:id/cost-rate`
- **Auth:** GET viewer + `read:k8s`; PUT/DELETE **admin** + `write:k8s`, audited `k8s.cost_rate_set` / `k8s.cost_rate_cleared`
- **Body (PUT):** `{ costPerCoreHour: 0–100, costPerGibHour: 0–100, currency: ISO-4217 (default USD) }` (strict)

#### `GET /api/v1/k8s/clusters/:id/capacity/forecast`
- **Auth:** viewer + `read:k8s` · **Query:** `days` 3–180 (default 30)
- **Response:** `{ pools: PoolForecast[] }` — per pool `cpu`/`memory` `{ share, slopePerDay, daysToTight (85%), daysToFull, r2 }`, `limiting`, `confidence` (`low` under 3 days or r² < 0.4; `medium` under 14 days, r² < 0.75 or the pool resized), `reason`, `sentence`, `history[]`. Sorted soonest-full first.
- **Notes:** reads `k8s_capacity_daily`, which `probeClusterHealth` upserts each probe (peak requests, latest allocatable, per pool via `poolOf`); a failed write never fails the probe. No cluster call.

#### `GET|POST /api/v1/k8s/owners` · `PATCH|DELETE /api/v1/k8s/owners/:ownerId`
- **Auth:** GET viewer + `read:k8s`; writes editor + `write:k8s`, audited `k8s.owner_create|update|delete`
- **Query (GET):** `clusterId?` (also returns any-cluster rules), `namespace?`
- **Body (POST):** `{ clusterId: uuid|null, namespace, kind: deployments|statefulsets|daemonsets|cronjobs|jobs|null, name|null, team, ownerUserId: uuid|null, contact, escalation: [{afterMinutes, channel: email|slack|teams|pagerduty|phone|other, contact}] ≤6 ascending, runbookUrl: http(s)|null, notes }`. `kind`+`name` both or neither; at least one of team/owner/contact/escalation. PATCH edits the people fields only — moving a rule's scope is delete + create.
- **Errors:** `409 owner_rule_exists` (one rule per exact scope), `400 owner_not_member`, `404` for another workspace's cluster or rule.
- **Resolution:** workload on this cluster > workload on any cluster > namespace on this cluster > namespace on any cluster > the workload's `team`/`owner` labels; the answer carries `source` and `ruleId`.
