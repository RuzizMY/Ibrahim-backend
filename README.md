# ibrahim-service

Backend for **Ibrahim**, an observability and deployment platform: telemetry ingest
(logs, traces, metrics over HTTP/OTLP/gRPC), search and dashboards, alerting, workflows
and pipelines, application deploys, infrastructure and cloud-account management, and an
AI assistant. TypeScript (Node 22, ESM, strict) on Fastify + Drizzle + BullMQ, plus a Go
port of the hot telemetry path.

## Self-host on one server — one command

```sh
# HTTPS: point example.com, api.example.com and storage.example.com at the server first
curl -fsSL https://raw.githubusercontent.com/RuzizMY/Ibrahim-backend/main/install.sh \
  | sudo sh -s -- --domain example.com --email you@example.com

# trial on a private network: plain HTTP on the server's IP (UI :80, API :8080, storage :9000)
curl -fsSL https://raw.githubusercontent.com/RuzizMY/Ibrahim-backend/main/install.sh | sudo sh
```

Installs Docker if missing, then runs Postgres (pgvector), Redis, Elasticsearch,
SeaweedFS (S3), the API, the worker, the web UI and Caddy (automatic HTTPS) from
`deploy/compose/` in `/opt/ibrahim`. Needs 4 GB RAM (8 GB recommended). Run it again to
upgrade: images are pulled again, and generated secrets are kept. Then open
`/register`, create your account, and close sign-up with `--signup off`.
`sh install.sh --help` lists every option (`status`, `logs`, `uninstall [--purge]`,
`--build` to build the images on the server, `GHCR_TOKEN` for private images).

For Kubernetes, use `ibrahimctl` instead (`deploy/ibrahimctl/README.md`).

## Architecture

One codebase, several processes. Each Node process has its own Postgres pool sized by
`PROCESS_ROLE` (see `ecosystem.config.cjs` and `docs/MIGRATIONS.md`).

| Process | Entrypoint | Default port | Role |
|---|---|---|---|
| api | `src/server.ts` (`src/app.ts`) | `PORT` 3000 | REST API under `/api/v1`, auth/SSO, realtime hub, terminal/k8s-exec websockets |
| worker | `src/worker.ts` | `WORKER_HEALTH_PORT` 3001 (health only) | BullMQ consumers: alerts, deployments, pipelines, workflows, assistant indexing, schedulers |
| runtime | `src/runtime.ts` | `RUNTIME_PORT` 3004 | Public data plane: deployed SQL endpoints (`/x/*`) and mock servers (`/m/*`) |
| ingest | `src/ingest.ts` or Go `ibrahim-ingest-go/cmd/ingest` | `INGEST_PORT` 4318, `INGEST_GRPC_PORT` 4317 | Telemetry receive, normalize, enqueue |
| telemetry-worker | Go `ibrahim-ingest-go/cmd/worker` | 3002 (health) | Consumes `telemetry-ingest`, bulk-writes to Elasticsearch |

- `INGEST_INLINE` (on outside production) and `RUNTIME_INLINE` (on by default) register
  the ingest and runtime routes on the API process too, so local dev is one server.
- In production pm2 runs `ibrahim-worker` with `--exclude telemetry`; the Go
  telemetry-worker is then the only telemetry consumer. Run only one of the Node and Go
  ingest processes. See `ibrahim-ingest-go/README.md`.

Backing services:

- **PostgreSQL** via Drizzle ORM (`src/db/`, migrations in `drizzle/`). Tables live in the
  `DB_SCHEMA` schema (`ibrahim`). Production uses Supabase.
- **Redis** for BullMQ queues (`src/queue/`), caches, rate limits and realtime fan-out.
- **Elasticsearch** for telemetry and search.
- **S3 / MinIO** for artifacts, dataset files and the telemetry dead-letter queue.
- **DuckDB** (`@duckdb/node-api`) for in-process analytics and federated queries (`src/modules/analytics/`).

## Quick start

```bash
docker compose up -d            # redis, elasticsearch, minio (no postgres)
# run Postgres locally (e.g. Homebrew/Postgres.app) and create a database `ibrahim`
cp .env.example .env            # then fill in DATABASE_URL, VAULT_MASTER_KEY, ...
npm ci
npm run db:migrate
npm run dev:all                 # api + worker with watch mode
```

`npm run dev:split` also runs ingest as its own process (`INGEST_INLINE=0`).
Generate a vault key with `openssl rand -base64 32`.

## Scripts

| Script | What it does |
|---|---|
| `dev` / `dev:all` / `dev:split` | API in watch mode / API + worker / API + ingest + worker |
| `worker`, `ingest`, `runtime` | Run a single process with tsx |
| `build` / `build:fast` | `tsc` / esbuild into `dist/` (copies telemetry protos) |
| `start:prod` | API + worker from `dist/` |
| `typecheck` | `tsc --noEmit` |
| `lint` / `lint:fix` | Biome lint (`lint:fix` applies safe fixes) |
| `format` | Biome format (formatter is disabled in `biome.jsonc` for now) |
| `test` / `test:watch` / `test:coverage` | Vitest |
| `db:generate` / `db:migrate` / `db:check` | Drizzle migration generate / apply / safety lint |
| `vault:rotate`, `queue:clean`, `telemetry:dlq-replay` | Operational runbooks, see below |
| `agent:release` | Release the collector agent (`scripts/agent-release.ts`) |

## Testing

```bash
npm test
npm run test:coverage           # writes coverage/ (text summary, lcov, json-summary)
```

Tests are integration-heavy and run against **local** services, not the `.env` database:
`config.ts` skips `.env` under `NODE_ENV=test`, so tests use the default
`postgres://localhost:5432/ibrahim` and local Redis. `docker compose up -d` provides
Redis, Elasticsearch and MinIO (bucket and credentials are set in `vitest.config.ts`).
Apply new migrations to the local test database before running the suite. Coverage
thresholds in `vitest.config.ts` are a ratchet floor: raise them as coverage improves.

## Lint

`npm run lint` runs Biome with the recommended rules and is the CI gate. Rules with a
backlog of existing hits are set to `warn` in `biome.jsonc` (each with a reason) so they
stay visible without failing the build; move them back to `error` once cleaned up.
Formatting is configured to the house style (2 spaces, single quotes, no semicolons,
120 columns) but not enforced yet.

## Configuration

All configuration is environment variables, validated by the zod schema in
`src/config.ts` (the source of truth for names and defaults). `.env.example` documents
the common ones. Main groups:

- Core: `NODE_ENV`, `PORT`, `HOST`, `PROCESS_ROLE`, `CORS_ORIGINS`, `WEB_URL`
- Database: `DATABASE_URL`, `DB_SCHEMA`, `DB_POOL_MAX*`, statement/idle timeouts
- Redis / Elasticsearch / S3: `REDIS_URL`, `ES_URL`, `S3_*`
- Secrets vault: `VAULT_MASTER_KEY`, `VAULT_KEY_VERSION`, `VAULT_MASTER_KEY_PREVIOUS`
- Auth: `ALLOW_REGISTRATION`, `COOKIE_SAME_SITE`, `DEPLOYMENT_MODE`, Supabase keys,
  OIDC single sign-on (`AUTH_OIDC_*`), `AUTH_PASSWORD_LOGIN`
- Ingest / runtime split: `INGEST_INLINE`, `INGEST_PORT`, `INGEST_GRPC_PORT`, `RUNTIME_INLINE`, `RUNTIME_PORT`
- Telemetry: `TELEMETRY_*` (DLQ prefix, retention, guards)
- AI: model providers (`OLLAMA_*`, `AZURE_OPENAI_*`), assistant (`ASSISTANT_*`)
- Exposure: `METRICS_TOKEN`, `PUBLIC_OPENAPI`

Never commit real values; `.env*` (except `.env.example`) is gitignored.

## Deployment

**Current path: pm2 on a VM.** `ecosystem.config.cjs` defines `ibrahim-api`,
`ibrahim-worker`, `ibrahim-runtime`, `ibrahim-ingest` (Go) and
`ibrahim-telemetry-worker` (Go), with kill timeouts sized for graceful drain.

```bash
npm ci && npm run build
(cd ibrahim-ingest-go && GOOS=linux GOARCH=amd64 go build -o bin/ibrahim-ingest ./cmd/ingest \
  && GOOS=linux GOARCH=amd64 go build -o bin/ibrahim-telemetry-worker ./cmd/worker)
npm run db:migrate              # by hand; nothing migrates at boot
sudo pm2 restart ecosystem.config.cjs --update-env
```

**Containers:** a `Dockerfile` and a Helm chart at `deploy/helm/ibrahim-service` package
the same processes for Kubernetes. (`deploy/helm/ibrahim-agent` is the collector agent
DaemonSet, a separate chart.)

**CI:** `.github/workflows/ci.yml` is the CI pipeline (lint is the gate described above).

## Observability

- `GET /healthz`: liveness. `GET /readyz`: readiness (DB, Redis, queue); returns 503 as
  soon as shutdown starts. Ingest and runtime expose their own; the worker serves
  `/healthz` on `WORKER_HEALTH_PORT`.
- `GET /metrics`: Prometheus. Requires `Authorization: Bearer $METRICS_TOKEN`; without a
  token it is loopback-only in dev and refused in production.
- Tracing: set `OTEL_EXPORTER_OTLP_ENDPOINT` to export OpenTelemetry traces.
- Logs: pino JSON on stdout.

## API

- All application routes are under `/api/v1`.
- OpenAPI document: `GET /api/v1/openapi.json` (requires auth in production unless `PUBLIC_OPENAPI=1`).
- Versioning and deprecation policy: `docs/API_VERSIONING.md`.

## Runbooks

All three operational scripts are **dry runs by default**; add `-- --apply` to write.

### Replay the telemetry DLQ

Batches that failed to reach Elasticsearch are written to object storage at
`<TELEMETRY_DLQ_PREFIX>/<signal>/<yyyy-mm-dd>/<workspace>/...ndjson.gz`.

```bash
npm run telemetry:dlq-replay -- --date 2026-10-23                       # list, every signal
npm run telemetry:dlq-replay -- --signal logs --date 2026-10-23 --apply
npm run telemetry:dlq-replay -- --kind rejected --limit 10 --apply
```

With `--apply` each object is re-enqueued and then moved to `<prefix>-replayed/`
(or deleted with `--delete`), only after the enqueue succeeds. Documents ES rejected for
a mapping reason will be rejected again; check the `errors` in the object header first.

### Rotate the vault key

1. Set the new `VAULT_MASTER_KEY`, bump `VAULT_KEY_VERSION`, and put the old key in `VAULT_MASTER_KEY_PREVIOUS`.
2. `npm run vault:rotate` to see what can and cannot be re-wrapped, then `npm run vault:rotate -- --apply`.

Only the wrapped data keys change; secret ciphertext is untouched and no plaintext is
printed. The script refuses to run without `VAULT_MASTER_KEY`.

### Clean finished queue jobs

```bash
npm run queue:clean             # counts per queue
npm run queue:clean -- --apply  # removes completed + failed jobs
```

Waiting, delayed and active jobs and the job schedulers are never touched.

### Graceful restart

`pm2 restart` sends SIGTERM. The API fails `/readyz`, drains for a few seconds, then
closes (hard exit at about 25 s, `kill_timeout` 30 s). The worker gives in-flight jobs up
to `SHUTDOWN_TIMEOUT_MS` (55 s, `kill_timeout` 60 s). Do not lower `kill_timeout`, or pm2
will SIGKILL mid-drain. Restart one app at a time with `pm2 restart <name> --update-env`.

### Migrations

Read `docs/MIGRATIONS.md` before writing one. In short: `npm run db:generate`, then
`npm run db:check` (fails on locking or destructive patterns), then `npm run db:migrate`
over a direct/session connection (not the transaction pooler). Build indexes on live
tables `CONCURRENTLY` by hand first, and follow expand/contract for schema changes.
