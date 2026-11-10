# Ibrahim Backend — Production / Enterprise Gap Analysis

_Audit date: 2026-10-23 · Scope: `ibrahim-service` (Fastify + Drizzle/Postgres + BullMQ/Redis + Elasticsearch + DuckDB + S3/MinIO, plus `ibrahim-ingest-go`) · ~174k LOC, 44 modules, ~160 test files, 89 migrations._

This document lists what the backend lacks to operate as a production, enterprise-grade platform comparable to Datadog (observability) and Vercel (deploy/hosting). Findings come from a static read of the code. Items marked ✅ **verified** were reproduced or confirmed directly. Everything else is from code review and should be re-checked before work starts.

**Summary.** Product breadth is already strong: OTLP ingest, logs, traces, alerts, deploys and rollback, domains, the infra agent, k8s, cloud cost and the AI assistant. The weak layer is underneath: security hardening, reliability, and operational basics (CI, containers, self-observability). Fix that layer before adding features.

---

## Priority overview

| Priority | Theme | Target |
|---|---|---|
| **P0** | Security emergencies | Week 1 |
| **P1** | Reliability & data loss | Weeks 2–4 |
| **P2** | Ops & engineering basics | Weeks 2–6 |
| **P3** | Enterprise features (identity, RBAC, audit, billing) | Months 2–3 |
| **P4** | Product feature gaps vs Datadog / Vercel | Month 3+ |

---

## P0 — Security emergencies

### 1. Secrets committed to git ✅ verified
- `.env` and `.env.local` are tracked (`git ls-files`). `.env.local` is not in `.gitignore`. More than 10 commits are titled "Update .env". The remote is `github.com:nurhaqimkamaruddin/Ibrahim-backend`.
- They contain real values for `DATABASE_URL`, `VAULT_MASTER_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_DB_PASSWORD`, `AWS_SMOKE_SECRET_ACCESS_KEY`, `MCP_OAUTH_CLIENT_SECRET` and `AUTH_OIDC_CLIENT_SECRET`.
- **Fix:**
  1. Rotate **every** secret listed above. Rotation is the real fix, because the repo history already holds the old values.
  2. Run `git rm --cached .env .env.local`.
  3. Add `.env*` and `!.env.example` to `.gitignore`.
  4. Scrub history with `git filter-repo` and force-push. This needs team coordination, since everyone has to re-clone.

### 2. Hardcoded fallback secrets accepted in production ✅ verified
- `src/lib/vault.ts:29`: `config.VAULT_MASTER_KEY || 'dev-vault-master-key-change-me'`. A TODO notes the production check was removed.
- `src/config.ts:677`: `COOKIE_SECRET` defaults to `'dev-cookie-secret-change-me'`.
- `src/config.ts:708`: `MCP_OAUTH_CLIENT_SECRET` defaults to `'dev-mcp-secret-change-me'`.
- The master key is derived with plain SHA-256 (`vault.ts:24`), and there is no KMS.
- **Fix:**
  1. Add a `superRefine` on the env schema that fails startup when `isProd` and a secret is missing or matches `/change-me/`.
  2. Re-encrypt existing secrets off the fallback key using `npm run vault:rotate`.
  3. Wrap data keys with AWS KMS, GCP KMS or Vault Transit.

### 3. SSRF guard bypass via IPv6-mapped addresses ✅ verified
- In `src/lib/ssrf.ts:51`, the private-range check only matches the dotted form `::ffff:1.2.3.4`.
- Node's URL parser normalises `http://[::ffff:169.254.169.254]/` to `[::ffff:a9fe:a9fe]`. That form fails the regex, so cloud metadata and loopback become reachable.
- NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) are not checked either.
- DNS is resolved once for the check (`:93`) and again at fetch time (`:130`), which allows DNS rebinding.
- **Fix:**
  1. Parse addresses with `ipaddr.js` and unwrap mapped, NAT64 and 6to4 forms.
  2. Connect to the already-validated IP using an undici `Agent` with a custom `lookup`.

### 4. Outbound fetchers that skip the SSRF guard
- Slack and Teams `webhookUrl`: `src/modules/data-sources/senders.ts:160,194`.
- Bearer data source `baseUrl` probe: `src/modules/data-sources/drivers.ts:393`.
- Self-hosted git provider `baseUrl`, which follows redirects **with the token attached**: `src/modules/pipelines/providers.ts:112,123,131,243`.
- Postgres, Mongo and Elasticsearch connectors to arbitrary hosts: `drivers.ts:34`.
- **Fix:** send every user-supplied URL or host through `guardedFetch` / `assertPublicTarget`, including the DB drivers on the cloud deployment.

### 5. Python workflow sandbox escape ✅ verified
- `src/modules/workflows/sandbox/python.ts:36-41` only monkey-patches `socket.socket`, `create_connection` and `getaddrinfo`.
- User code can still call `import os; os.system(...)`, `import _socket` or `subprocess`.
- User code can also read `/proc/<ppid>/environ`, which exposes the worker's environment (vault key, DB credentials). Setting `env: {}` only protects the child process.
- Result: any editor who can build workflows gets code execution on the worker.
- **Fix:** run Python in nsjail, gVisor or Firecracker, with no network, a separate UID and a read-only filesystem.

### 6. Docker executor not hardened
- `src/modules/workflows/executors/docker.ts:84-96` runs user-chosen images on the default bridge network.
- There is no CapDrop, PidsLimit, read-only rootfs, no-new-privileges or default memory cap, so containers can reach internal services and cloud metadata.
- **Fix:** set `NetworkMode: 'none'` (or an egress-filtered network), `CapDrop: ['ALL']`, `PidsLimit`, `SecurityOpt: ['no-new-privileges']` and `ReadonlyRootfs`, and consider the `runsc` runtime.

### 7. Realtime SSE ignores token workspace binding
- `src/modules/realtime/routes.ts:46-49` authorizes by `userId` only.
- A token bound to workspace A, with any scope, can therefore stream workspace B's channels, including logs via `?workspaceId=` (`src/modules/telemetry/routes.ts:259`).
- **Fix:** pass the token's bound workspace and scopes into `realtime.authorize`.

---

## P1 — Reliability & data loss

### Critical

| Gap | Evidence | Fix |
|---|---|---|
| **Telemetry lost if ES is down for more than ~62s.** Jobs use `attempts: 6` with exponential backoff from 2s, then `removeOnFail: {count: 50}`. No DLQ. Per-doc bulk rejects are only logged. | `src/modules/telemetry/queue.ts:47-55`, `ibrahim-ingest-go/internal/telemetry/service.go:301-308`, `telemetry/store.ts:84-93` | Allow many more attempts with backoff capped near 60s. Send final failures and rejected docs to S3/MinIO for replay. |
| **Redis RAM is the only write-ahead buffer.** Up to 5,000 docs per job × 50,000 job shed threshold ≈ 250M docs. Depth counts jobs, not bytes. Guards fail open on a Redis error. A Redis OOM stalls **every** BullMQ queue. | `config.ts:526-528`, `queue.ts:75`, `guards.ts` | Shed on Redis `used_memory` or bytes queued. Long term, move the telemetry buffer to Redpanda/Kafka, Redis Streams or a disk WAL in the Go ingest. |
| **DB connections oversubscribed.** `DB_POOL_MAX=4` × 5 processes = 20 against a 15-client Supabase session pooler. Overflow is refused (`EMAXCONNSESSION`), not queued. Worker concurrency (50+) shares 4 connections. | `src/config.ts:43-55`, `ecosystem.config.cjs:11-70`, `src/worker.ts:203-264` | Use the Supabase transaction pooler (port 6543) with `prepare: false`, or PgBouncer. Size pools per role. |
| **Uncached Postgres lookup on every ingest request.** | `telemetry/ingest-routes.ts:62-82`, `infra/service.ts:46-54`, Go `service.go:134-160` | Token-hash → tenant LRU cache (30–60s TTL), with revocation pushed over Redis pub/sub. |
| **No HA or DR.** pm2 on a single host, single-node ES, backups and restore drill still a TODO. | `ecosystem.config.cjs:6`, `src/events/index.ts:16`, `docs/plans/17-hardening-polish.md:27` | Container images with ≥2 replicas per role behind a load balancer. Managed PITR plus ES SLM snapshots. Quarterly restore drill. |

### High

- **Per-tenant quotas off by default.**
  - `TELEMETRY_ENFORCE_LIMITS=false` (`config.ts:556`), so one tenant can fill the shared queue and every tenant gets 429s.
  - Cardinality limits only emit an HLL warning (`config.ts:569-571`).
  - **Fix:** enforce limits by default and cap each workspace's share of the queue.
- **Most BullMQ queues: 1 attempt, no timeout, no stalled-job tuning.**
  - `createWorker` sets only concurrency (`src/queue/index.ts:37-45`).
  - Nothing alerts on failed jobs.
  - **Fix:** default attempts and backoff per queue, a processor timeout wrapper, and an alert on the size of the failed set.
- **Scheduler lock races.**
  - Renewal is a non-atomic `get` then `pexpire` (`src/queue/scheduler.ts:33-35`).
  - `stop()` deletes the lock without checking it still owns it (`:53`).
  - Sweeps can overlap across replicas (`worker.ts:240,258`).
  - **Fix:** Lua compare-and-pexpire and compare-and-del, plus a per-sweep Redis lock.
- **Postgres tables grow without bound.**
  - There is no `PARTITION BY` in any of the 89 migrations.
  - These tables have no retention: `audit_logs`, `analytics_events`, `infra_command_results`, `pentest_exchanges`, `shedding_events`, `app_deploy_events`. Workflow and pipeline runs are only deleted together with their parent.
  - The analytics beacon does one synchronous INSERT per pageview (`pipelines/edge-routes.ts:282`).
  - **Fix:** monthly range partitions (pg_partman), retention jobs, and batched beacon inserts through the queue.
- **Migrations are not zero-downtime safe.**
  - None of the 89 files uses `CREATE INDEX CONCURRENTLY`; there are 199 plain `CREATE INDEX`.
  - `drizzle-kit migrate` is run by hand.
  - **Fix:** use CONCURRENTLY for new indexes, adopt the expand/contract pattern, and add a `lock_timeout` guard.

### Medium

- **No global DB `statement_timeout` or `idle_in_transaction_session_timeout`.** It is only set in `query-proxy/sql.ts:99` and `state-machines/actions.ts:115`. **Fix:** set it in `src/db/index.ts`.
- **Graceful shutdown is incomplete.**
  - No Fastify `requestTimeout` or `forceCloseConnections`, so SSE streams can block `app.close()`.
  - `/readyz` is not flipped to failing before close.
  - No `unhandledRejection` handler.
  - **Fix:** on SIGTERM, fail readiness, drain, close with `forceCloseConnections`, and set pm2/k8s `kill_timeout`.
- **No circuit breakers, and some outbound `fetch` calls have no timeout** (`auth/oidc.ts`, `pipelines/providers.ts`). **Fix:** add timeouts everywhere, plus breakers around ES and external APIs.
- **No API-level load shedding.** `src/modules/shedding` acts on customer nodes, not on the platform itself. **Fix:** add `@fastify/under-pressure` and a global per-token rate limit.
- **No storage tiering or rollups.**
  - One ES cluster stores one doc per metric point.
  - ILM only does rollover and delete (`events/retention.ts:121-140`).
  - **Fix:** ILM warm/cold phases with searchable snapshots, ES TSDS with downsampling for metrics, and Parquet on S3 for long retention.
- **Alert reconcile does sequential Redis calls per rule across all tenants** (`alerts/scheduling.ts:45-57`). **Fix:** compare in bulk and pipeline the calls.
- **No shared query-result cache.** There are 21 per-process in-memory Maps. **Fix:** a Redis cache for dashboard and query results, keyed by query hash and time bucket.

---

## P2 — Ops & engineering basics

| Gap | Evidence | Fix |
|---|---|---|
| **No CI/CD at all.** No `.github/`, no lint, typecheck or test gate. Deploys are done by hand through pm2 with a hardcoded nvm path. | `ecosystem.config.cjs:5`, README | GitHub Actions running `npm ci && npm run typecheck && npm test` (with Redis, ES and MinIO services) on every PR, plus a build-and-deploy job. |
| **No Dockerfile or Helm chart for the service.** `deploy/` only covers the Go agent. The agent DaemonSet runs as root with no CPU limit and no probes. | `deploy/helm/ibrahim-agent/templates/daemonset.yaml:83`, `values.yaml:63-68` | Multi-stage, non-root Dockerfile. Helm chart with Deployments for api, worker, runtime and ingest, plus HPA, PDB, probes on `/healthz` and `/readyz`, and ExternalSecrets. |
| **The service doesn't observe itself.** Only `collectDefaultMetrics`, no OpenTelemetry, no `traceparent` propagation, no pino `redact`. | `health/routes.ts:8`, `src/app.ts:36-37` | `@opentelemetry/sdk-node` auto-instrumentation (fastify, pg, ioredis, bullmq), HTTP-duration and queue-depth metrics, pino redaction. |
| **No lint or format tooling.** | `package.json` | Biome (or eslint + typescript-eslint), enforced in CI. |
| **OpenAPI is mostly empty.** About 80 `schema:` declarations cover ~920 routes, because validation happens via `.parse()` inside handlers. No SDK. | `src/app.ts:84-97` | Move validation into the Fastify `schema` (zod type provider) and generate a TS SDK in CI. |
| **Outbound webhooks unsigned.** | `src/modules/alerts/notify.ts:285-300` | Add an `X-Ibrahim-Signature: t=…,v1=HMAC-SHA256(…)` header plus a delivery ID, with retries. |
| **Test gaps.** No tests for `secrets`, `workspaces`, `api-tokens`, `topology`, `health`. One or fewer for `mcp`, `sql-scripts`, `overview`, `visualizations`, `query-proxy`, `saved-searches`, `state-machines`. No coverage thresholds. Not hermetic (depends on a remote DB). | `test/`, `vitest.config.ts` | v8 coverage with thresholds, testcontainers Postgres, a k6 smoke test of the service itself. |
| **Inconsistent pagination.** `src/lib/pagination.ts` is used in only ~32 files; ~241 mixed `limit`/`offset` usages. | — | Standardise list endpoints on the cursor helper. |
| **Idempotency is opt-in.** | `src/plugins/idempotency.ts` | Require an `Idempotency-Key` on create endpoints that touch infra or money. |
| **No API deprecation policy.** Only `/api/v1` exists. | `src/app.ts:108,113` | Document versioning and add `Deprecation` / `Sunset` headers. |
| **Docs.** The README is one pm2 command. `docs/` is untracked and the root design docs show as deleted in git. | `git status` | Commit `docs/`. Write a README covering setup, architecture and runbooks. |

---

## P3 — Enterprise features

### Identity & access
- **No MFA.** No TOTP, WebAuthn or passkeys. **Fix:** add them, with workspace-admin enforcement.
- **No SAML and no SCIM.** SSO is a single OIDC provider for the whole deployment (`src/modules/auth/sso.ts:13-15,63`). **Fix:** per-workspace SAML/OIDC with verified domains, plus SCIM 2.0 Users/Groups.
- **Coarse RBAC.** There are only 4 fixed roles (`src/plugins/auth.ts:9-10`). Resource ACLs exist only for dashboards (`src/db/schema/dashboards.ts:329`). **Fix:** a permissions table, custom roles, and resource-level grants for projects, secrets and clusters.
- **Session gaps.**
  - The 7-day sliding TTL has no absolute limit (`auth/sessions.ts:43`).
  - Users cannot list sessions or revoke a single one.
  - There is no self-service password change or reset.
  - Login timing reveals whether a user exists, because argon2 is skipped for unknown emails (`auth/routes.ts:107`).
- **API token gaps.**
  - Expiry is optional with no maximum (`api-tokens/routes.ts:43`).
  - There are no service-account principals; tokens inherit the creator's role.
  - There is no IP/CIDR allowlist.
- **OIDC `state` is not tied to the browser,** so login CSRF is possible (`auth/oidc.ts:143`). **Fix:** also set it as a signed cookie.

### Tenant isolation
- **Isolation is enforced only in application code.** There is no Postgres RLS.
- **Many mutations update by `id` alone** after a workspace-filtered read (`pipelines/edge-routes.ts:147,181`, `data-sources/routes.ts:205`, `pipelines/git-routes.ts:115`).
- **`vault.get` takes no workspace parameter** (`src/lib/vault.ts:136`).
- **`/k8s/clusters/:id/stream` looks up the cluster without a workspace filter** (`k8s/routes.ts:867`).
- **Fix:** put `workspace_id` in every UPDATE/DELETE `WHERE`, and consider RLS with `SET app.workspace_id`.

### Web security
- **Rate limiting is opt-in.** `global: false` (`src/app.ts:76`), only about 10 routes opt in, and buckets are never keyed by workspace.
- **No helmet or security headers, and CSRF relies only on SameSite.** `COOKIE_SAME_SITE=none` is allowed (`config.ts:686`). **Fix:** check Origin on state-changing requests and register `@fastify/helmet`.
- **SSH host keys are never verified** (`infra/terminal.ts`), which allows MITM. **Fix:** TOFU host-key pinning per node.
- **No PII redaction.**
  - pino has no `redact`, and URLs with `?token=` get logged.
  - Telemetry ingest does no scrubbing.
  - **Fix:** redaction plus ingest-side scrubbing rules.
- **Weak data-protection defaults.** No S3 SSE-KMS option in `src/lib/storage.ts`, DB TLS not enforced, no data-residency or region controls.

### Audit log
- **"Append-only" is only a code comment** (`src/db/schema/auth.ts:82`). There is no DB trigger, REVOKE or hash chain.
- **No user-facing list or export API,** no SIEM streaming, and the event mirror keeps only 90 days.
- **Logins are audited only in the user's first workspace** (`auth/routes.ts:117-119`).
- **Fix:** an INSERT-only DB role plus a hash chain, `GET /audit-logs` with export, and a streaming sink (S3, Splunk, Datadog).

### Billing & entitlements
- **No billing.** No Stripe, plans, subscriptions or invoices. `src/db/schema/workspace-limits.ts` only holds quotas set by operators.
- **No per-tenant feature flags.** Flags are env booleans only.
- **Fix:** plans and entitlements tables, usage-metering events, Stripe metered billing, and per-workspace feature flags.

---

## P4 — Product gaps vs Datadog / Vercel

### Datadog coverage

| Capability | Status | Notes |
|---|---|---|
| OTLP ingest (logs, traces, metrics; HTTP + gRPC) | ✅ Strong | `telemetry/ingest-routes.ts`, `otlp-grpc.ts`, Go ingest |
| Trace search / detail / service edges | ✅ Strong | `telemetry/traces.ts` |
| Flame graph / waterfall aggregation | 🟡 Partial | Data exists; no backend aggregation |
| Log search, facets, histogram, live tail | ✅ Strong | `telemetry/search.ts`, `tail.ts` |
| Log pipelines / parsing / sampling | ✅ Strong | `parsers.ts`, `enrich.ts`, `sampling.ts` |
| Log archives + rehydration | 🟡 Partial | ILM retention only |
| Custom metrics, Prometheus scrape, cardinality | ✅ Strong | `observe/scraper.ts`, `prometheus.ts` |
| Metric rollups / downsampling | 🟡 Partial | Schema columns, no job |
| Host agent / infra / k8s / cloud inventory | ✅ Strong | `infra/`, `k8s/`, `cloud-accounts/` |
| RUM / browser SDK / Core Web Vitals | ❌ Missing | Only pageview analytics |
| Synthetics | 🟡 Partial | HTTP probes + k6; no browser or multi-location |
| SLOs / error budgets | ✅ Strong | `slos/` objects + budget/history; multi-window burn-rate rules (`slo` alert kind) |
| Monitors: threshold / composite | ✅ Strong | `alerts/schemas.ts` |
| Monitors: anomaly / forecast | ❌ Missing | Deliberately left out (`alerts/schemas.ts:242`) |
| Incident management | 🟡 Partial | `support/incidents.ts`, postmortems |
| On-call schedules / rotations | 🟡 Partial | Single escalation timer + PagerDuty sender |
| Notebooks | ❌ Missing | — |
| CSPM / SIEM | ❌ Missing | — |
| App security testing | 🟡 Partial | `pentest/`, Cloudflare WAF |
| Continuous profiling | ❌ Missing | — |
| Error tracking (exception grouping) | ❌ Missing | — |
| DB monitoring | ❌ Missing | Template only |
| Cloud cost | ✅ Strong | `cloud-accounts/cost-*.ts` |
| AI / Watchdog equivalent | ✅ Strong | `assistant/`, `remediation/`, `autofix.ts` |

### Vercel coverage

| Capability | Status | Notes |
|---|---|---|
| Git integration | 🟡 Partial | OAuth/PAT webhooks, not a GitHub App |
| Per-PR preview deployments + URL + PR comment | 🟡 Partial | PR builds and branch envs exist; no ephemeral preview URL |
| Build pipeline / caching | 🟡 Partial | Deps cache only, disabled for PRs (`dockerhost.ts:83`) |
| Immutable deploys + instant rollback + canary | ✅ Strong | `pipelines/releases.ts`, `deployments/rollback.ts`, `canary.ts` |
| Custom domains + auto TLS | ✅ Strong | `applications/domains.ts`, `cloudflare/` |
| Edge / CDN | 🟡 Partial | Static assets + Cloudflare; no own PoPs |
| Serverless / edge functions | ❌ Missing | — |
| Env vars per environment | ✅ Strong | `applications/environments.ts` |
| Log streaming | ✅ Strong | `applications/logs.ts`, telemetry tail |
| Analytics / Speed Insights | 🟡 Partial | Pageviews; no Web Vitals |
| Cron jobs | ✅ Strong | `workflows/`, `state-machines/` |
| Managed storage (KV / blob / PG) | 🟡 Partial | No app-facing KV or blob |
| Firewall / WAF | ✅ Strong | `edge-routes.ts`, `cloudflare/firewall.ts` |
| Teams / RBAC | 🟡 Partial | See P3 |
| Billing | ❌ Missing | See P3 |

### Top 10 feature gaps by leverage
1. **Error tracking.** Fingerprint `exception.*` attributes in `telemetry/normalize.ts` and add an Issues view. Cheap, because the data already arrives.
2. **Per-PR preview deployments** with a URL and a GitHub PR comment or check. The core Vercel loop; the PR webhooks and branch environments already exist.
3. **On-call schedules, rotations and multi-step escalation policies.**
4. **SLO burn-rate alerts and error-budget objects.** ✅ Done: `src/modules/slos/`, migration `0089_slos`.
5. **RUM / browser SDK with Core Web Vitals.** Covers both Datadog RUM and Vercel Speed Insights.
6. **GitHub App** in place of OAuth/PAT, for per-repo installs, the Checks API and deployment statuses.
7. **Anomaly and forecast monitors,** starting with a seasonal baseline such as rolling median + MAD.
8. **Log archive to S3 with rehydration.** A major cost lever.
9. **Remote build and layer cache,** enabled for PR builds too.
10. **Multi-location synthetics and browser tests,** run through the existing agents.

Lower priority: notebooks (built on `pages/`), continuous profiling, DB monitoring, CSPM/SIEM, a serverless function runtime.

---

## What is already solid

- **Platform:** OTLP over HTTP (JSON and protobuf) and gRPC. A Go ingest port. 429 + `Retry-After` backpressure. Atomic Lua rate and quota guards.
- **Process model:** api, worker, runtime and ingest run as separate processes. Realtime fans out over Redis pub/sub with replay, so the API is effectively stateless. Scheduler leader election.
- **Auth:** argon2id. Opaque 256-bit session IDs that are `httpOnly` and `secure` in production. OIDC with PKCE, nonce and single-use state.
- **API tokens:** hashed with SHA-256, bound to a workspace, scoped, expirable and revocable, with last-used tracking.
- **Authorization:** `requireRole` / `requireScope` on ~121 routes. Not-found returned instead of forbidden to avoid revealing resources. Secret reveal is admin-only and audited.
- **Vault:** AES-256-GCM envelope encryption with versioned key rotation.
- **Sandboxing:** isolated-vm with memory and timeout limits. Terminal and exec WebSockets use single-use tickets, with audit and recording.
- **Validation and errors:** zod-validated config and bodies. Exact-origin CORS. OpenAPI behind auth in production. One consistent error envelope, including 503 + `Retry-After` on pool exhaustion.
- **TypeScript:** `strict` with `noUncheckedIndexedAccess`.
- **Audit coverage:** 151 `writeAudit` calls across 36 modules.

---

## Suggested roadmap

| Phase | Work |
|---|---|
| **Week 1** | P0 #1–7: rotate and scrub secrets, startup secret guard, SSRF fix and coverage, sandbox and Docker isolation, SSE workspace binding. |
| **Weeks 2–3** | CI pipeline, Dockerfile + Helm chart, telemetry DLQ to S3, transaction pooler / PgBouncer, ingest token cache, quotas on by default, BullMQ default retries and timeouts. |
| **Month 2** | OpenTelemetry for the service itself plus metrics, backups + PITR + restore drill, table partitioning and retention, global rate limit + helmet + Origin check, MFA, global `statement_timeout`, graceful shutdown. |
| **Month 3+** | SAML/SCIM, custom RBAC + resource ACLs, RLS, audit export + hash chain, billing + entitlements, error tracking, PR preview deployments, on-call, SLO burn-rate alerts. |
