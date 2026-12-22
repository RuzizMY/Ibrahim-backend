import { z } from 'zod'
import { parseEnabledModules } from './lib/modules.js'

// Load .env into process.env for local dev/prod runs (Node ≥20.12). Skipped
// under test (vitest sets NODE_ENV=test + its own env) and when DATABASE_URL is
// already exported, so an explicit environment always wins over the file.
if (process.env.NODE_ENV !== 'test' && !process.env.DATABASE_URL) {
  try {
    process.loadEnvFile()
  } catch {
    /* no .env file — rely on the ambient process env */
  }
}

/**
 * Boolean env var. `z.coerce.boolean()` is wrong here — it reads the string "false"
 * as true, which turns a deliberate opt-out into an opt-in.
 */
const envFlag = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : /^(1|true|yes|on)$/i.test(v)))

/** An Elasticsearch retention duration (`30d`, `12h`), or blank for keep-forever. */
const RETENTION_RE = /^\d+(d|h|m|s)$/
const esRetention = z
  .string()
  .transform((v) => v.trim())
  .refine((v) => v === '' || RETENTION_RE.test(v), 'an ES duration like 30d or 12h, or blank to keep forever')

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  /**
   * Interface to bind. Unset means loopback in dev — a laptop on an untrusted network
   * should not be a listener — and 0.0.0.0 in production, where a container has to be
   * reachable. Binding wider in dev is then a deliberate `HOST=0.0.0.0`, not a default.
   */
  HOST: z.string().optional(),
  /**
   * Node's `server.requestTimeout`: the time allowed to RECEIVE a whole request
   * (headers + body). It does not bound the response, so SSE streams and WebSocket
   * upgrades are unaffected; it is sized for a large upload on a slow link. 0 = off.
   */
  SERVER_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(0).default(300_000),
  /**
   * Socket inactivity timeout (Fastify `connectionTimeout`). Off by default: a quiet
   * SSE stream between heartbeats is idle by this measure. 0 = off.
   */
  SERVER_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(0).default(0),
  /**
   * On SIGTERM, /readyz fails first and the process keeps serving this long so the
   * load balancer stops routing here before the listener closes. Unset = 5000 in
   * production, 0 elsewhere.
   */
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).optional(),
  /** After close starts, in-flight requests get this long before every socket (SSE included) is cut. */
  SHUTDOWN_CLOSE_GRACE_MS: z.coerce.number().int().min(0).default(10_000),
  /** Hard exit if shutdown has not finished by then. Keep below pm2/k8s kill_timeout. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(25_000),
  /**
   * Which product modules this deployment loads, schedules and exposes (src/lib/modules.ts
   * MODULE_KEYS), comma-separated — e.g. `apps,observe,alerts,fleet`. Blank = all. A
   * disabled module's routes are never mounted (404), its workers and schedulers never
   * start, and `/me/access` reports it under `disabledModules`. Core routes (auth,
   * workspaces, tokens, secrets, teams, realtime) are always on. An unknown key fails startup.
   */
  /**
   * docs/PLATFORM_SETTINGS.md — who may edit deployment-wide settings in /settings →
   * Platform: comma-separated emails. Empty = any signed-in OWNER of a workspace,
   * which is right for a self-hosted single-organisation install and wrong for a
   * deployment shared by unrelated teams — set it there.
   */
  PLATFORM_ADMIN_EMAILS: z.string().default(''),
  /**
   * Break-glass: boot on env + defaults only. Database platform settings are not
   * applied and the build-host registry is ignored (builds use DOCKER_HOST).
   */
  IBRAHIM_IGNORE_DB_SETTINGS: envFlag(false),
  ENABLED_MODULES: z
    .string()
    .optional()
    .transform((v, ctx) => {
      try {
        return parseEnabledModules(v)
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: (err as Error).message })
        return z.NEVER
      }
    }),
  /**
   * @fastify/under-pressure on the API: past any of these, requests get 503 +
   * Retry-After (health and metrics exempt). 0 disables a check; always off in test.
   */
  PRESSURE_MAX_EVENT_LOOP_DELAY_MS: z.coerce.number().int().min(0).default(1_000),
  PRESSURE_MAX_HEAP_USED_BYTES: z.coerce.number().int().min(0).default(0),
  PRESSURE_MAX_RSS_BYTES: z.coerce.number().int().min(0).default(0),
  PRESSURE_RETRY_AFTER_S: z.coerce.number().int().min(1).default(10),
  /** Global cap per API token, per minute, across every route (ingest exempt). 0 = off. */
  RATE_LIMIT_TOKEN_PER_MIN: z.coerce.number().int().min(0).default(1_200),
  DATABASE_URL: z.string().default('postgres://localhost:5432/ibrahim'),
  /** Postgres schema all app tables live in (Supabase). Set on connection search_path. */
  DB_SCHEMA: z.string().default('ibrahim'),
  /**
   * Connections *per process*, and there is more than one process: `npm start` runs
   * the API and the worker side by side, `dev:split` adds ingest and the edge proxy.
   * The ceiling that matters is the pooler's, not ours — Supabase's session-mode
   * pooler defaults to 15 clients, so a per-process 10 oversubscribes it with two
   * processes and the extra connections are refused with `EMAXCONNSESSION` (a 500 on
   * whichever request drew the short straw) rather than queued. 4 keeps `start`
   * inside the default with room for a dev-watch restart overlapping itself, a
   * drizzle migration and a psql session; raise it alongside the pooler's own
   * pool_size, never past it. Pair it with DB_POOL_IDLE_TIMEOUT: the cap is what we
   * may hold, the idle timeout is what makes us stop holding it.
   */
  DB_POOL_MAX: z.coerce.number().int().min(1).default(4),
  /** Seconds an unused connection is kept before it is handed back to the pooler. */
  DB_POOL_IDLE_TIMEOUT: z.coerce.number().int().min(1).default(20),
  /**
   * Which process this is — `api`, `worker`, `ingest` or `runtime`. Set per app in
   * ecosystem.config.cjs; it picks the per-role pool size below. Env, not code, on
   * purpose: src/db/index.ts opens the pool at import time, before any entrypoint
   * body runs. Unset = `api` sizing.
   */
  PROCESS_ROLE: z.enum(['api', 'worker', 'ingest', 'runtime']).optional(),
  /** Per-role pool caps; each falls back to DB_POOL_MAX. Sum them across processes against the pooler's limit. */
  DB_POOL_MAX_API: z.coerce.number().int().min(1).optional(),
  DB_POOL_MAX_WORKER: z.coerce.number().int().min(1).optional(),
  DB_POOL_MAX_INGEST: z.coerce.number().int().min(1).optional(),
  DB_POOL_MAX_RUNTIME: z.coerce.number().int().min(1).optional(),
  /**
   * The pooler's client limit (Supabase session mode: 15; transaction mode: much
   * higher, see the dashboard). 0 = unknown, no check. When set, every process sums
   * the per-role pools of DB_POOL_ROLES at boot and logs an error if the plan cannot
   * fit — `EMAXCONNSESSION` at 3am is the same arithmetic, found later.
   */
  DB_POOL_BUDGET: z.coerce.number().int().min(0).default(0),
  /**
   * The Node processes this deployment runs, comma-separated (one entry per process;
   * repeat a role per replica, e.g. `api,api,worker,runtime`). Go processes and
   * one-off sessions are what DB_POOL_RESERVE is for.
   */
  DB_POOL_ROLES: z.string().default('api,worker'),
  /** Connections kept free for migrations, psql, the Go processes and a restart overlap. */
  DB_POOL_RESERVE: z.coerce.number().int().min(0).default(3),
  /**
   * postgres-js named prepared statements. A transaction-mode pooler (Supabase :6543,
   * PgBouncer pool_mode=transaction) hands each transaction a different server
   * connection, so a statement prepared on one is missing on the next — must be false
   * there. Unset = true, except a DATABASE_URL on port 6543 turns it off automatically.
   */
  DB_PREPARE: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : /^(1|true|yes|on)$/i.test(v))),
  /** Server-side cap on any one statement (ms, 0 = off). Long jobs raise it with SET LOCAL. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(30_000),
  /** A session left idle inside an open transaction is killed after this (ms, 0 = off). */
  DB_IDLE_IN_TX_TIMEOUT_MS: z.coerce.number().int().min(0).default(60_000),
  SUPABASE_URL: z.string().optional(),
  SUPABASE_PUBLISHABLE_KEY: z.string().optional(),
  SUPABASE_SECRET_KEY: z.string().optional(),
  SUPABASE_JWKS_URL: z.string().optional(),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  /**
   * Where BullMQ lives — every Queue/Worker connection, the queue depth + `INFO memory`
   * read ingest sheds on, and the queue maintenance scripts. Blank = REDIS_URL, so a
   * one-Redis deployment is unchanged. Set apart so a cache/session memory spike cannot
   * OOM every queue: run this one with `maxmemory-policy noeviction` (BullMQ must never
   * have a key evicted) and REDIS_URL with `allkeys-lru`. Sessions, caches, locks, rate
   * limits and pub/sub stay on REDIS_URL. The Go ingest reads the same variable.
   */
  QUEUE_REDIS_URL: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim())),
  ES_URL: z.string().default('http://localhost:9200'),
  /**
   * docs/CLICKHOUSE.md — the platform telemetry store. Blank = not configured: nothing is
   * bootstrapped, /readyz reports `telemetryStore: null`, and every signal keeps reading and
   * writing Elasticsearch. The three users are separate on purpose (§3): the admin only runs
   * the schema bootstrap, the writer can only INSERT, the reader is readonly=2 behind a row policy.
   */
  CLICKHOUSE_URL: z.string().trim().default(''),
  CLICKHOUSE_DATABASE: z
    .string()
    .trim()
    .regex(/^[a-z_][a-z0-9_]*$/, 'a plain lowercase identifier')
    .default('telemetry'),
  CLICKHOUSE_ADMIN_USER: z.string().default('ibrahim_admin'),
  CLICKHOUSE_ADMIN_PASSWORD: z.string().default(''),
  CLICKHOUSE_WRITER_USER: z.string().regex(/^[a-z_][a-z0-9_]*$/).default('ibrahim_writer'),
  CLICKHOUSE_WRITER_PASSWORD: z.string().default(''),
  CLICKHOUSE_READER_USER: z.string().regex(/^[a-z_][a-z0-9_]*$/).default('ibrahim_reader'),
  CLICKHOUSE_READER_PASSWORD: z.string().default(''),
  /** client-side request timeout; the server-side cap for reads is CLICKHOUSE_READER_MAX_EXECUTION_S */
  CLICKHOUSE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  /** the reader's settings profile (§3) — a ceiling no compiled query can raise */
  CLICKHOUSE_READER_MAX_MEMORY_BYTES: z.coerce.number().int().min(64 * 1024 * 1024).default(2 * 1024 ** 3),
  CLICKHOUSE_READER_MAX_EXECUTION_S: z.coerce.number().int().min(1).default(30),
  CLICKHOUSE_READER_MAX_THREADS: z.coerce.number().int().min(1).default(4),
  /** §8.2: parts older than this move to the S3 cold volume. Read by the C3 table migrations. */
  CLICKHOUSE_COLD_AFTER: z.string().trim().regex(/^\d+(d|h)$/, 'a duration like 3d or 36h').default('3d'),
  /**
   * §2.2 — the deployment-wide telemetry store, for every signal at once:
   *   es          Elasticsearch only (default)
   *   dual        write both, read Elasticsearch (ES stays the source of truth)
   *   clickhouse  ClickHouse only — the platform Elasticsearch is not touched
   * A per-signal TELEMETRY_WRITE_<SIGNAL> / TELEMETRY_READ_<SIGNAL> that is set overrides it.
   * Resolved in telemetry-store/modes.ts.
   */
  TELEMETRY_STORE: z.enum(['es', 'dual', 'clickhouse']).default('es'),
  /**
   * §2.2 — per-signal override of TELEMETRY_STORE: where the worker writes. Unset = follow
   * TELEMETRY_STORE. `dual` writes Elasticsearch first (still the
   * source of truth) and then ClickHouse, where a failure never fails the job (§6.4). Boot
   * refuses a write mode no read mode pairs with (see TELEMETRY_READ_*).
   */
  TELEMETRY_WRITE_LOGS: z.enum(['es', 'dual', 'clickhouse']).optional(),
  TELEMETRY_WRITE_TRACES: z.enum(['es', 'dual', 'clickhouse']).optional(),
  TELEMETRY_WRITE_METRICS: z.enum(['es', 'dual', 'clickhouse']).optional(),
  TELEMETRY_WRITE_EVENTS: z.enum(['es', 'dual', 'clickhouse']).optional(),
  /**
   * §2.2 / §7.2 — per-signal override of TELEMETRY_STORE: where readers read. Unset = follow
   * TELEMETRY_STORE. `shadow` serves Elasticsearch and, on a
   * TELEMETRY_SHADOW_SAMPLE share of calls, runs the same read on ClickHouse after the answer
   * is sent and records how the two compare. Boot refuses a pair that would read a store
   * nobody writes: `clickhouse`/`shadow` need WRITE `dual` (or `clickhouse` for `clickhouse`).
   */
  TELEMETRY_READ_LOGS: z.enum(['es', 'shadow', 'clickhouse']).optional(),
  TELEMETRY_READ_TRACES: z.enum(['es', 'shadow', 'clickhouse']).optional(),
  TELEMETRY_READ_METRICS: z.enum(['es', 'shadow', 'clickhouse']).optional(),
  TELEMETRY_READ_EVENTS: z.enum(['es', 'shadow', 'clickhouse']).optional(),
  /** §7.2 — the share of reads compared in shadow mode (0–1) */
  TELEMETRY_SHADOW_SAMPLE: z.coerce.number().min(0).max(1).default(0.1),
  /**
   * §8.3 — rows one ClickHouse read may scan before it stops and answers `partial`
   * (`read_overflow_mode = 'break'`). What bounds a contains search, which no index serves.
   */
  TELEMETRY_QUERY_MAX_ROWS: z.coerce.number().int().min(10_000).default(500_000_000),
  /** §6.3 — the fire-and-forget emit buffer flushes at whichever comes first */
  CLICKHOUSE_EMIT_FLUSH_MS: z.coerce.number().int().min(100).default(1_000),
  CLICKHOUSE_EMIT_MAX_ROWS: z.coerce.number().int().min(1).default(1_000),
  /** §6.4 — how often the dual-write lag DLQ is replayed into ClickHouse (0 = never, run the script) */
  CLICKHOUSE_LAG_REPLAY_INTERVAL_MS: z.coerce.number().int().min(0).default(5 * 60_000),
  S3_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_BUCKET: z.string().default('ibrahim'),
  /**
   * SigV4 signing region of the platform bucket. Unset = read it off an AWS endpoint
   * (`https://s3.ap-southeast-5.amazonaws.com`), else `us-east-1`, which MinIO accepts.
   * A wrong region is a hard refusal from AWS, not a slow path.
   */
  S3_REGION: z.string().optional(),
  VAULT_MASTER_KEY: z.string().optional(),
  VAULT_MASTER_KEY_PREVIOUS: z.string().optional(),
  VAULT_KEY_VERSION: z.coerce.number().int().min(1).default(1),
  HEALTH_CHECK_INTERVAL_MS: z.coerce.number().default(60_000),
  /** Apache Fineract event delivery tick. One job scans installed Fineract staging apps. */
  FINERACT_STREAM_INTERVAL_MS: z.coerce.number().default(15_000),
  /** worker's own /healthz listener (NFR 7.3 — alerting independent of api) */
  WORKER_HEALTH_PORT: z.coerce.number().default(3001),
  /**
   * IMPROVEMENT P1 — BullMQ worker robustness. Lock duration is how long a job's lock
   * lives between auto-renewals (a blocked event loop longer than this makes the job
   * look stalled); the stalled checker runs every STALLED_INTERVAL and re-queues a
   * stalled job at most MAX_STALLED_COUNT times before failing it.
   */
  WORKER_LOCK_DURATION_MS: z.coerce.number().int().min(5_000).default(60_000),
  WORKER_STALLED_INTERVAL_MS: z.coerce.number().int().min(5_000).default(30_000),
  WORKER_MAX_STALLED_COUNT: z.coerce.number().int().min(0).default(1),
  /** processor wall-clock cap for queues whose policy has no timeoutMs of its own; 0 = off */
  WORKER_DEFAULT_TIMEOUT_MS: z.coerce.number().int().min(0).default(10 * 60_000),
  /** failed-set monitor: how often to read every queue's failed count, and the alert line */
  QUEUE_FAILED_MONITOR_INTERVAL_MS: z.coerce.number().int().min(0).default(60_000),
  QUEUE_FAILED_ALERT_THRESHOLD: z.coerce.number().int().min(1).default(50),
  /** overridable so tests can point the telegram dispatcher at a mock server */
  TELEGRAM_API_BASE: z.string().default('https://api.telegram.org'),
  /** PLAN_10 Phase 3 — same override seam for the slack / whatsapp senders */
  SLACK_API_BASE: z.string().default('https://slack.com/api'),
  WHATSAPP_API_BASE: z.string().default('https://graph.facebook.com/v20.0'),
  /** DATADOG_IMPLT_2 O4 — PagerDuty Events API v2; overridable so tests can point it at a stub */
  PAGERDUTY_EVENTS_URL: z.string().default('https://events.pagerduty.com/v2/enqueue'),
  WORKFLOW_MAX_OUTPUT_BYTES: z.coerce.number().int().default(256 * 1024),
  /**
   * WORKFLOW_DAG W3 — a task output past WORKFLOW_MAX_OUTPUT_BYTES spills to
   * object storage as a dataset; these bound what that costs.
   * MATERIALIZE_BYTES is the ceiling on reading a spilled dataset back INTO
   * memory (retry seeding, sandbox `data.read`) — past it the consumer must
   * stream it in chunks instead.
   */
  WORKFLOW_DATASET_TTL_DAYS: z.coerce.number().int().min(1).default(14),
  WORKFLOW_MAX_MATERIALIZE_BYTES: z.coerce.number().int().default(64 * 1024 * 1024),
  /** multipart part size for a spilled dataset — also the writer's flush threshold */
  WORKFLOW_DATASET_PART_BYTES: z.coerce.number().int().min(5 * 1024 * 1024).default(8 * 1024 * 1024),
  /**
   * PLAN_8 / WORKFLOW_DAG_2 — Spark is submitted from Ibrahim, but compute runs
   * in a Spark provider. `spark-submit` covers local, standalone, YARN and
   * Kubernetes masters; Livy is the HTTP option for managed clusters.
   */
  SPARK_SUBMIT_BIN: z.string().default('spark-submit'),
  SPARK_LIVY_URL: z.string().optional(),
  SPARK_LIVY_POLL_MS: z.coerce.number().int().min(250).default(2_000),
  SPARK_LIVY_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(15 * 60_000),
  SPARK_K8S_MASTER: z.string().default(''),
  SPARK_EMR_API_BASE: z.string().default(''),
  SPARK_DATAPROC_API_BASE: z.string().default(''),
  /** overridable so tests can point git provider drivers at mock servers (plan 09) */
  GITHUB_API_BASE: z.string().default('https://api.github.com'),
  GITLAB_API_BASE: z.string().default('https://gitlab.com/api/v4'),
  BITBUCKET_API_BASE: z.string().default('https://api.bitbucket.org/2.0'),
  /**
   * docs/CONNECT_APPS.md §3 — the deployment's GitHub App. github.com's web host
   * (manifest, install and OAuth pages; overridable for tests and GHES).
   */
  GITHUB_WEB_BASE: z.string().default('https://github.com'),
  /**
   * The App configured by the operator (the hosted edition). All four set = this
   * App, and the in-product setup is off. Unset = an owner may create one from
   * /settings with GitHub's manifest flow (GITHUB_APP_SELF_SETUP), stored in the vault.
   * The private key is PEM; `\n` escapes are accepted for single-line env files.
   */
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  GITHUB_APP_WEBHOOK_SECRET: z.string().optional(),
  /** needed to verify who installed it (request-OAuth-on-install) */
  GITHUB_APP_CLIENT_ID: z.string().optional(),
  GITHUB_APP_CLIENT_SECRET: z.string().optional(),
  /**
   * Whether a workspace OWNER may register the deployment's GitHub App from the
   * UI. Right for a self-hosted deployment (one company); turn it OFF on a shared,
   * multi-tenant one — whoever owns the App on GitHub can mint keys for every
   * installation, including other customers'.
   */
  GITHUB_APP_SELF_SETUP: envFlag(true),
  /**
   * docs/CONNECT_APPS.md §4 — "Connect with X" over a plain OAuth authorization-code
   * flow. Web hosts (authorize + token pages), overridable for tests. A self-managed
   * GitLab's host is part of its registration instead.
   */
  GITLAB_WEB_BASE: z.string().default('https://gitlab.com'),
  BITBUCKET_WEB_BASE: z.string().default('https://bitbucket.org'),
  SLACK_WEB_BASE: z.string().default('https://slack.com'),
  /** Jira Cloud OAuth (3LO): consent + token host, and the API gateway every connected site is called through */
  ATLASSIAN_AUTH_BASE: z.string().default('https://auth.atlassian.com'),
  ATLASSIAN_API_BASE: z.string().default('https://api.atlassian.com'),
  /** Notion public-integration OAuth host (authorize + token) */
  NOTION_OAUTH_BASE: z.string().default('https://api.notion.com'),
  /** ClickUp: consent page host, and the REST API (token endpoint included) */
  CLICKUP_WEB_BASE: z.string().default('https://app.clickup.com'),
  CLICKUP_API_BASE: z.string().default('https://api.clickup.com/api/v2'),
  /** Cloudflare OAuth host (consent + token). API calls go to CLOUDFLARE_API_BASE. */
  CLOUDFLARE_WEB_BASE: z.string().default('https://dash.cloudflare.com'),
  /** DigitalOcean OAuth host (consent + token). API calls go to DO_API_BASE. */
  DIGITALOCEAN_WEB_BASE: z.string().default('https://cloud.digitalocean.com'),
  /**
   * The OAuth application the operator registered (hosted edition). Both set = that
   * application, and the in-product "Register app" for the provider is off.
   */
  GITLAB_OAUTH_CLIENT_ID: z.string().optional(),
  GITLAB_OAUTH_CLIENT_SECRET: z.string().optional(),
  BITBUCKET_OAUTH_CLIENT_ID: z.string().optional(),
  BITBUCKET_OAUTH_CLIENT_SECRET: z.string().optional(),
  SLACK_OAUTH_CLIENT_ID: z.string().optional(),
  SLACK_OAUTH_CLIENT_SECRET: z.string().optional(),
  JIRA_OAUTH_CLIENT_ID: z.string().optional(),
  JIRA_OAUTH_CLIENT_SECRET: z.string().optional(),
  NOTION_OAUTH_CLIENT_ID: z.string().optional(),
  NOTION_OAUTH_CLIENT_SECRET: z.string().optional(),
  CLICKUP_OAUTH_CLIENT_ID: z.string().optional(),
  CLICKUP_OAUTH_CLIENT_SECRET: z.string().optional(),
  CLOUDFLARE_OAUTH_CLIENT_ID: z.string().optional(),
  CLOUDFLARE_OAUTH_CLIENT_SECRET: z.string().optional(),
  /** Space-separated scope ids selected on the OAuth client; blank = the default set (connect/providers.ts) */
  CLOUDFLARE_OAUTH_SCOPES: z.string().optional(),
  DIGITALOCEAN_OAUTH_CLIENT_ID: z.string().optional(),
  DIGITALOCEAN_OAUTH_CLIENT_SECRET: z.string().optional(),
  /** Space-separated scopes; blank = `read` (connect/providers.ts) */
  DIGITALOCEAN_OAUTH_SCOPES: z.string().optional(),
  /**
   * Whether a workspace OWNER may register a provider's OAuth application from
   * /settings (stored in the vault, deployment-wide). Right for self-hosted; turn it
   * OFF on a shared deployment, for the same reason as GITHUB_APP_SELF_SETUP.
   */
  CONNECT_APPS_SELF_SETUP: envFlag(true),
  /** §12.3 runner: wall-clock cap per pipeline job (container killed past it) */
  PIPELINE_JOB_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15 * 60_000),
  PIPELINE_LOG_MAX_LINES: z.coerce.number().int().default(5000),
  /**
   * PLAN_11 R1 §16 — the ceiling a job definition's `resources` block is clamped
   * to. A pipeline definition is user input; without a ceiling one job could ask
   * for the whole runner host and starve every other build on it.
   */
  PIPELINE_MAX_JOB_CPUS: z.coerce.number().min(0.1).default(4),
  PIPELINE_MAX_JOB_MEMORY_MB: z.coerce.number().int().min(64).default(8192),
  PIPELINE_MAX_JOB_DISK_MB: z.coerce.number().int().min(256).default(20480),
  /**
   * PLAN_11 R2 §12 — the `scan` step's scanner. Pinned rather than `:latest`,
   * so a build that passed yesterday is not failed today by a scanner upgrade
   * nobody asked for; the vulnerability database inside it still updates.
   */
  PIPELINE_SCANNER_IMAGE: z.string().default('aquasec/trivy:0.58.1'),
  /**
   * Build-tool downloads kept between runs: one named docker volume per project,
   * `<prefix>-<projectId>`. Without it a Maven or Gradle job re-downloads every
   * dependency on every job, inside the job timeout. Nothing evicts these — a
   * host short on disk removes the volumes, and the next run refills them.
   */
  PIPELINE_DEP_CACHE: envFlag(true),
  PIPELINE_DEP_CACHE_VOLUME_PREFIX: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).default('ibrahim-deps'),
  /**
   * docs/CI_GAPS.md G1 — a pull-request build starts from a COPY of the default
   * branch's dependency cache (package downloads only, never tool config), and
   * its writes are thrown away with the container. Off = pull requests build
   * cold, as before. GitHub Actions lets a PR restore the base branch's cache the
   * same way; turn this off where a fork contributor must not be able to read
   * private packages a release build downloaded.
   */
  PIPELINE_DEP_CACHE_PR_SEED: envFlag(true),
  /**
   * docs/CI_GAPS.md G2 — `docker-build` to a registry tag builds with BuildKit,
   * pulls `<repo>:buildcache` as its layer cache and (outside pull requests)
   * pushes it back beside the image. Off = every image builds the way it did
   * before: the classic builder, whatever this daemon happens to hold locally.
   */
  PIPELINE_DOCKER_LAYER_CACHE: envFlag(true),
  /**
   * applications/slim-image.ts — a generated Node image sends only the app's
   * subfolder (outside workspace monorepos) and drops dev dependencies before
   * `docker-build`, each skipped with a logged reason when it cannot be shown
   * safe. Applied per build, never stored. Off = the image step runs as written.
   */
  PIPELINE_SLIM_IMAGES: envFlag(true),
  PIPELINE_NEXT_BUILD_CACHE: envFlag(true),
  /**
   * How many `docker-build` steps may use one Docker daemon at the same time,
   * across every worker that shares its `DOCKER_HOST` (see pipelines/buildlock.ts).
   * Parallel classic-builder builds restoring the same cached layer can corrupt
   * the daemon's image store. 1 = one build at a time; 0 = no lock.
   */
  PIPELINE_DOCKER_BUILD_SLOTS: z.coerce.number().int().min(0).default(1),
  /**
   * docs/PLATFORM_SETTINGS.md P0 — pipeline runs one worker process drives at once
   * (the `pipeline-jobs` BullMQ concurrency; was hard-coded 5). With build hosts in
   * the registry (P1) one worker drives every host, so keep this >= the sum of
   * their run slots. Applied live from the database.
   */
  PIPELINE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(5),
  /**
   * How long a `docker-build` step may queue for a build slot before it fails.
   * Separate from PIPELINE_JOB_TIMEOUT_MS: the job's work clock is paused while
   * it queues, so a job's worst-case wall clock is this plus the job timeout.
   */
  PIPELINE_DOCKER_SLOT_WAIT_MS: z.coerce.number().int().min(1000).default(10 * 60_000),
  /**
   * docs/BUILDKIT.md B1 — which engine builds `docker-build` images.
   * `classic`: the Engine API classic builder (one build per Docker host at a
   * time). `buildkit`: the buildkitd at PIPELINE_BUILDKIT_ADDR, driven by
   * `buildctl` in a helper container; falls back to `classic` when buildkitd
   * is not configured or cannot be reached. A step's `with.builder` overrides
   * this for one pipeline.
   */
  PIPELINE_IMAGE_BUILDER: z.enum(['classic', 'buildkit']).default('classic'),
  /** buildkitd address as the helper container sees it, e.g. `tcp://buildkitd:1234`. Empty = BuildKit off. */
  PIPELINE_BUILDKIT_ADDR: z.string().default(''),
  /** image that carries `buildctl` (the helper); pin it to the buildkitd version */
  PIPELINE_BUILDKIT_IMAGE: z.string().default('moby/buildkit:v0.18.2'),
  /** Docker network the helper joins to reach buildkitd. Empty = the default bridge. */
  PIPELINE_BUILDKIT_NETWORK: z.string().default(''),
  /** how many builds may run on one buildkitd at once (0 = no limit) */
  PIPELINE_BUILDKIT_CONCURRENCY: z.coerce.number().int().min(0).default(4),
  /**
   * Folder on the worker holding `ca.pem`, `cert.pem`, `key.pem` for mutual
   * TLS to buildkitd. Empty = plain TCP, which lets anything that reaches the
   * port run builds as root on that host — only acceptable on a private network.
   */
  PIPELINE_BUILDKIT_TLS_DIR: z.string().default(''),
  /**
   * docs/BUILDKIT.md B2 — on BuildKit, give a generated Python Dockerfile's
   * install package-cache mounts (per project, never for pull requests).
   * Off = build the generated Dockerfile exactly as written.
   */
  PIPELINE_BUILDKIT_CACHE_MOUNTS: envFlag(true),
  /**
   * docs/BUILDKIT.md B5 — a pool of buildkitd. A comma list of tcp:// addresses,
   * `srv+tcp://<record>` (a Kubernetes headless Service's SRV name, re-read every
   * PIPELINE_BUILDKIT_DISCOVERY_MS), or a JSON array of
   * `{ addr, name?, concurrency?, workspaces? }`. Empty = PIPELINE_BUILDKIT_ADDR alone.
   */
  PIPELINE_BUILDKIT_POOL: z.string().default(''),
  PIPELINE_BUILDKIT_DISCOVERY_MS: z.coerce.number().int().min(1000).default(30_000),
  /** how long a builder that did not answer is tried last */
  PIPELINE_BUILDKIT_DOWN_MS: z.coerce.number().int().min(0).default(60_000),
  /** how long a build waits for its usual builder before taking a free slot on another */
  PIPELINE_BUILDKIT_SPILL_AFTER_MS: z.coerce.number().int().min(0).default(30_000),
  /**
   * docs/BUILDKIT.md B6 — the Railpack image. One pin for both halves: its
   * `/railpack prepare` writes the plan and the same image is the BuildKit
   * gateway frontend that reads it, so the two can never disagree on format.
   */
  PIPELINE_RAILPACK_FRONTEND: z.string().default('ghcr.io/railwayapp/railpack-frontend:v0.46.1'),
  /** how long `railpack prepare` may take (it downloads tool version lists) */
  PIPELINE_RAILPACK_PREPARE_TIMEOUT_MS: z.coerce.number().int().min(5_000).default(180_000),
  /**
   * docs/BUILDKIT.md B3 — on BuildKit, an image whose tag names a registry is
   * kept as a tarball on the worker, scanned from it and pushed from it by
   * PIPELINE_PUSH_IMAGE; it is never loaded into the Docker daemon. Off = load
   * it and push through the daemon, as B1 did.
   */
  PIPELINE_BUILDKIT_PUSH_DIRECT: envFlag(true),
  /** carries `crane` and a shell (the `debug` variant); pushes B3 archives */
  PIPELINE_PUSH_IMAGE: z.string().default('gcr.io/go-containerregistry/crane/debug:v0.22.1'),
  /**
   * Docker network the pusher joins. `host` (default) reaches the registry the
   * way the daemon's own push did; empty = the default bridge.
   */
  PIPELINE_PUSH_NETWORK: z.string().default('host'),
  /**
   * docs/CI_GAPS.md G7 — "Debug this job": a re-run of a failed job's container,
   * stopped before the failing step, with a browser terminal into it. Off = the
   * route answers `debug_disabled`. The limits are the container's whole life
   * and how long it may sit with nobody typing; both end it, audited.
   */
  PIPELINE_DEBUG_ENABLED: envFlag(true),
  PIPELINE_DEBUG_MAX_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(120),
  PIPELINE_DEBUG_IDLE_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(30),
  /** open debug containers per workspace — each is a full job container plus its services */
  /**
   * docs/CI_GAPS.md G11 — a job that says `oidc:` is handed a short-lived token
   * signed by this deployment (`IBRAHIM_OIDC_TOKEN`), so AWS / GCP / Azure can
   * trust the issuer instead of a stored key. The issuer is `PUBLIC_URL/oidc`,
   * which must be reachable by the cloud — off = `oidc:` fails the job, by name.
   */
  PIPELINE_OIDC_ENABLED: envFlag(true),
  /** the `aud` a job gets when it names none — AWS STS's, the common case */
  PIPELINE_OIDC_DEFAULT_AUDIENCE: z.string().min(1).default('sts.amazonaws.com'),
  /** token lifetime; never longer than the job may run */
  PIPELINE_OIDC_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  PIPELINE_DEBUG_MAX_PER_WORKSPACE: z.coerce.number().int().min(1).max(50).default(3),
  /** named docker volume for the vuln DB — a download per host, not per build */
  PIPELINE_SCAN_CACHE_VOLUME: z.string().default('ibrahim-scan-cache'),
  PIPELINE_SCAN_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(3600).default(600),
  /** a container scan exports the image to a temp file first; this bounds that */
  PIPELINE_MAX_SCAN_IMAGE_MB: z.coerce.number().int().min(64).default(8192),
  /** PLAN_11 R2 §42 — image signing container (used only when a cosign key is stored) */
  PIPELINE_COSIGN_IMAGE: z.string().default('gcr.io/projectsigstore/cosign:v2.4.1'),
  /** PLAN_11 R4 — hosted deploy targets; overridable so tests can point at mock servers */
  VERCEL_API_BASE: z.string().default('https://api.vercel.com'),
  RAILWAY_API_BASE: z.string().default('https://backboard.railway.app'),
  /** wall clock for one hosted-provider call (a deploy is POLLED, not held open) */
  DEPLOY_PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  /**
   * Publish each signature to the public Rekor transparency log. Off by
   * default: a private image's repository name and digest are not ours to
   * publish on a build's behalf.
   */
  PIPELINE_COSIGN_TLOG_UPLOAD: envFlag(false),
  /**
   * Private key for a `DOCKER_HOST=ssh://…` build host. docker-modem only ever
   * offers what an ssh-agent holds, and a server process (pm2, systemd, a
   * container) has no agent — so without this the first pull fails with ssh2's
   * "All configured authentication methods failed". Ignored for any other scheme.
   */
  DOCKER_SSH_KEY_PATH: z.string().optional(),
  DOCKER_SSH_KEY_PASSPHRASE: z.string().optional(),
  /** docker image used when a job's runsOn has no alias mapping and no "/" */
  PIPELINE_DEFAULT_IMAGE: z.string().default('node:20-bookworm'),
  /**
   * K6_TESTING L0 — performance tests. The engine image is pinned so a run is
   * reproducible. The caps are deployment-wide ceilings: a test may ask for less,
   * never more, and a `production` test is held to the tighter pair.
   */
  LOADTEST_K6_IMAGE: z.string().default('grafana/k6:1.0.0'),
  LOADTEST_MAX_VUS: z.coerce.number().int().min(1).default(500),
  LOADTEST_MAX_DURATION_SECONDS: z.coerce.number().int().min(10).default(1800),
  LOADTEST_MAX_RPS: z.coerce.number().int().min(1).default(2000),
  LOADTEST_PRODUCTION_MAX_VUS: z.coerce.number().int().min(1).default(100),
  LOADTEST_PRODUCTION_MAX_DURATION_SECONDS: z.coerce.number().int().min(10).default(300),
  LOADTEST_PRODUCTION_MAX_RPS: z.coerce.number().int().min(1).default(500),
  /** what one load generator container may use on its Docker host */
  LOADTEST_CPUS: z.coerce.number().min(0.1).default(2),
  LOADTEST_MEMORY_MB: z.coerce.number().int().min(128).default(2048),
  /** L1 test data: a file past either ceiling is refused, never truncated */
  LOADTEST_DATA_MAX_ROWS: z.coerce.number().int().min(1).default(50_000),
  LOADTEST_DATA_MAX_BYTES: z.coerce.number().int().min(1024).default(20 * 1024 * 1024),
  /**
   * L3: a run is refused unless its target host is a verified domain of the
   * workspace or one an admin approved. Off only for a deployment whose every
   * member is trusted to aim load anywhere — it is the control that stops the
   * platform being used against somebody else's site.
   */
  LOADTEST_REQUIRE_APPROVED_TARGET: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /**
   * L5: browser journeys. A second pinned image (the engine plus Chromium), and
   * caps of their own — one browser user is a whole browser, hundreds of MB, so
   * the ceiling is a handful, not hundreds.
   */
  LOADTEST_K6_BROWSER_IMAGE: z.string().default('grafana/k6:1.0.0-with-browser'),
  LOADTEST_BROWSER_MAX_VUS: z.coerce.number().int().min(1).default(10),
  LOADTEST_PRODUCTION_BROWSER_MAX_VUS: z.coerce.number().int().min(1).default(3),
  LOADTEST_BROWSER_MEMORY_MB: z.coerce.number().int().min(512).default(4096),
  /** L4: load generators one run may be spread across */
  LOADTEST_MAX_GENERATORS: z.coerce.number().int().min(1).max(20).default(5),
  /**
   * L4: a script-mode run may only dial the hosts its test declares (the target
   * plus `target.extraHosts`), each of which must be an approved target. Off
   * restores the L0 behaviour, where a script may call any public host.
   */
  LOADTEST_SCRIPT_HOST_ALLOWLIST: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** runs one workspace may have in flight at once */
  LOADTEST_MAX_CONCURRENT_RUNS: z.coerce.number().int().min(1).default(2),
  // BURPSUITE Phase 4 — safe active security checks. These bound a run from the platform's
  // side; a target's own rate limit (requests per second) is set on the target.
  /** security runs one workspace may have in flight at once */
  PENTEST_MAX_CONCURRENT_RUNS: z.coerce.number().int().min(1).default(2),
  /** requests one run may send in total, whatever its plan holds */
  PENTEST_MAX_REQUESTS_PER_RUN: z.coerce.number().int().min(1).max(1000).default(100),
  /** endpoints one run asks "do you answer without credentials" */
  PENTEST_MAX_AUTH_PROBES: z.coerce.number().int().min(0).max(200).default(25),
  PENTEST_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  /** the closest together a scheduled security scan may fire */
  PENTEST_SCHEDULE_MIN_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(10_080).default(60),
  /** scheduled scans one workspace may hold */
  PENTEST_MAX_SCHEDULES: z.coerce.number().int().min(1).max(1000).default(50),
  /** how often the sweep looks for scheduled scans that are due */
  PENTEST_SCHEDULE_SWEEP_MS: z.coerce.number().int().min(5_000).default(60_000),
  /** captured and replayed exchanges kept per security target; the oldest go first */
  PENTEST_MAX_EXCHANGES_PER_TARGET: z.coerce.number().int().min(10).max(50_000).default(2000),
  /** external scanner (Nuclei) container image, pinned */
  PENTEST_NUCLEI_IMAGE: z.string().default('projectdiscovery/nuclei:3.3.7'),
  /** external DAST scanner (OWASP ZAP) container image, pinned */
  PENTEST_ZAP_IMAGE: z.string().default('zaproxy/zap-stable:2.15.0'),
  /** external SCA/secret/misconfig scanner (Trivy) container image, pinned */
  PENTEST_TRIVY_IMAGE: z.string().default('aquasec/trivy:0.58.1'),
  /** external SAST scanner (Semgrep) container image, pinned */
  PENTEST_SEMGREP_IMAGE: z.string().default('semgrep/semgrep:1.97.0'),
  /** external agentic engine (Strix) container image — override to a pinned tag you trust */
  PENTEST_STRIX_IMAGE: z.string().default('ghcr.io/usestrix/strix:latest'),
  /** external agentic white-box engine (Shannon, AGPL-3.0) container image — override to a pinned tag you trust */
  PENTEST_SHANNON_IMAGE: z.string().default('ghcr.io/keygraphhq/shannon:latest'),
  /** PentAGI deployed instance base URL — unset = the PentAGI provider refuses with a clear message */
  PENTEST_PENTAGI_URL: z.string().url().optional(),
  /** PentAGI API bearer token (operator-set deployment credential, not a per-workspace secret) */
  PENTEST_PENTAGI_TOKEN: z.string().optional(),
  /** the registered k8s cluster id external pentest engines run their isolated jobs on; unset = provider runs refused with a clear message */
  PENTEST_SCANNER_CLUSTER_ID: z.string().optional(),
  /** §23 per-panel data timeout — one slow source 504s its own panel only */
  PANEL_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** §16 model provider proxies — overridable so tests can point drivers at mock servers */
  OPENAI_API_BASE: z.string().default('https://api.openai.com'),
  ANTHROPIC_API_BASE: z.string().default('https://api.anthropic.com'),
  HF_API_BASE: z.string().default('https://api-inference.huggingface.co'),
  REPLICATE_API_BASE: z.string().default('https://api.replicate.com'),
  BEDROCK_API_BASE: z.string().default('https://bedrock-runtime.us-east-1.amazonaws.com'),
  VERTEX_API_BASE: z.string().default('https://aiplatform.googleapis.com'),
  /** §16 self-hosted + OpenAI-compatible providers (a per-model `baseUrl` overrides these) */
  OLLAMA_API_BASE: z.string().default('http://localhost:11434'),
  /**
   * Ollama's runtime context defaults to ~2-4k tokens regardless of what the model
   * supports, and it truncates the prompt *from the front* — which silently deletes
   * the system prompt and tool definitions on assistant turns. Sent as
   * `options.num_ctx` on every chat call.
   */
  OLLAMA_NUM_CTX: z.coerce.number().int().min(2_048).default(16_384),
  GEMINI_API_BASE: z.string().default('https://generativelanguage.googleapis.com'),
  GROQ_API_BASE: z.string().default('https://api.groq.com/openai'),
  TOGETHER_API_BASE: z.string().default('https://api.together.xyz'),
  OPENROUTER_API_BASE: z.string().default('https://openrouter.ai/api'),
  DEEPSEEK_API_BASE: z.string().default('https://api.deepseek.com'),
  MISTRAL_API_BASE: z.string().default('https://api.mistral.ai'),
  XAI_API_BASE: z.string().default('https://api.x.ai'),
  COHERE_API_BASE: z.string().default('https://api.cohere.com'),
  /** azure_openai / openai_compatible have no sensible default — the model carries `baseUrl` */
  AZURE_OPENAI_API_BASE: z.string().default(''),
  AZURE_OPENAI_API_VERSION: z.string().default('2024-10-21'),
  /** §16.2 provider connectivity test / model listing wall-clock cap */
  MODEL_PROVIDER_TEST_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** §14.2 cloud-account provider drivers — overridable so tests can point them at mock servers */
  DO_API_BASE: z.string().default('https://api.digitalocean.com'),
  LINODE_API_BASE: z.string().default('https://api.linode.com'),
  HETZNER_API_BASE: z.string().default('https://api.hetzner.cloud'),
  VULTR_API_BASE: z.string().default('https://api.vultr.com'),
  CLOUDFLARE_API_BASE: z.string().default('https://api.cloudflare.com'),
  /** AWS: blank → real regional endpoints (sts/ec2/rds/ce.<region>.amazonaws.com); set to one base to redirect all AWS calls (tests) */
  AWS_API_BASE: z.string().default(''),
  /**
   * docs/BARE_HOST.md B0 (public PLAN §7A N2) — the platform's own AWS identity (an IAM role
   * or user ARN) that assumes a customer's provisioning role. The CloudFormation template
   * trusts exactly this principal. Blank = "create a server in your AWS" is switched off.
   */
  AWS_PROVISIONING_PRINCIPAL_ARN: z.string().default(''),
  /**
   * S3 https URL where the operator published the provisioning template
   * (`GET /cloud-servers/aws/template`). CloudFormation's quick-create link only takes an
   * S3 URL; blank = the connect screen offers the template as a download instead.
   */
  AWS_PROVISIONING_TEMPLATE_URL: z.string().default(''),
  /**
   * docs/CONNECT_APPS.md §4.7 — "Connect AWS" for reading an account (inventory, cost,
   * metrics): the identity the read-only CloudFormation role trusts. Blank = falls back to
   * AWS_PROVISIONING_PRINCIPAL_ARN; both blank = the button is off and the form's keys or
   * role ARN remain. Self-hosted: the IAM role or user this API itself runs as, which
   * needs `sts:AssumeRole` on `arn:aws:iam::*:role/*`.
   */
  AWS_CONNECT_PRINCIPAL_ARN: z.string().default(''),
  /**
   * S3 https URL of the published read-only template (`GET /connect/aws/template`).
   * CloudFormation's quick-create link only takes an S3 URL; blank = download + upload.
   */
  AWS_CONNECT_TEMPLATE_URL: z.string().default(''),
  GCP_API_BASE: z.string().default('https://www.googleapis.com'),
  GCP_OAUTH_BASE: z.string().default('https://oauth2.googleapis.com'),
  /** GKE's API is not served from www.googleapis.com; tests point both at one mock */
  GCP_CONTAINER_API_BASE: z.string().default('https://container.googleapis.com'),
  /** Cloud Monitoring (observed CPU for Compare & plan) lives on its own host too */
  GCP_MONITORING_API_BASE: z.string().default('https://monitoring.googleapis.com'),
  /** docs/BARE_HOST.md C3 — projects.testIamPermissions */
  GCP_RESOURCE_MANAGER_BASE: z.string().default('https://cloudresourcemanager.googleapis.com'),
  AZURE_API_BASE: z.string().default('https://management.azure.com'),
  AZURE_LOGIN_BASE: z.string().default('https://login.microsoftonline.com'),
  /** §14.2 cloud provider call wall-clock cap (ping/resources/cost) */
  CLOUD_PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /**
   * Cost-detail read cache. AWS Cost Explorer bills $0.01 PER REQUEST and its
   * data only refreshes every 8-24h, so an uncached drill-down would charge the
   * customer for re-asking a question whose answer cannot have changed. This is
   * a cache, never a store: nothing here is the record of anybody's bill.
   */
  CLOUD_COST_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(3600),
  /** commitments, anomalies and rightsizing move slower than the bill does */
  CLOUD_COST_EXTRAS_TTL_SECONDS: z.coerce.number().int().min(0).default(21_600),
  /** a cost analysis is cached against its billing window, never stored */
  CLOUD_COST_ANALYSIS_TTL_SECONDS: z.coerce.number().int().min(0).default(86_400),
  /** docs/CLOUD.md overview — how long one account's inventory read is reused across page loads */
  CLOUD_OVERVIEW_TTL_SECONDS: z.coerce.number().int().min(0).default(300),
  /** a credential not re-tested for this long is reported as a freshness finding */
  CLOUD_OVERVIEW_STALE_MINUTES: z.coerce.number().int().min(1).default(1440),
  /**
   * Vantage reference instance catalogue (Compare & plan). Public list prices,
   * never a bill. Off → the compare routes answer `catalog_disabled`. Check the
   * feed's terms before relying on it commercially.
   */
  CLOUD_CATALOG_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  CLOUD_CATALOG_BASE_URL: z.string().url().default('https://instances.vantage.sh'),
  CLOUD_CATALOG_TTL_SECONDS: z.coerce.number().int().min(60).default(86_400),
  CLOUD_CATALOG_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300_000),
  /** the EC2 feed is ~320 MB today; refuse a feed that has grown far past it */
  CLOUD_CATALOG_MAX_BYTES: z.coerce.number().int().min(1).default(1_000_000_000),
  /**
   * docs/CCC.md — Compare Cloud Costs pricing API, one adapter behind Cost
   * Intelligence. Blank key = not configured: estimates are priced from the
   * Vantage catalogue alone and say so. The key never leaves the server.
   */
  CCC_API_KEY: z.string().optional(),
  CCC_API_BASE_URL: z.string().url().default('https://comparecloudcosts.com'),
  CCC_TIMEOUT_MS: z.coerce.number().int().min(500).default(8_000),
  CCC_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  /** how long one pricing answer counts as current (doc §5: 6–24h) */
  CCC_CACHE_TTL_SECONDS: z.coerce.number().int().min(60).default(21_600),
  /** how long it is still kept to answer as STALE while CCC is unreachable */
  CCC_STALE_TTL_SECONDS: z.coerce.number().int().min(60).default(7 * 86_400),
  /** CLOUDFLARE C0 — read cache TTL for the Cloudflare REST API (per account + path) */
  CLOUDFLARE_CACHE_TTL_MS: z.coerce.number().int().min(0).default(60_000),
  /** CLOUDFLARE C0 — self-imposed ceiling per account per 5 min. Cloudflare's own
   *  limit is 1200/5min per TOKEN, and the shipped app-domain DNS writes share that
   *  token, so we stop below it rather than letting a UI sweep throttle publishing. */
  CLOUDFLARE_RATE_LIMIT: z.coerce.number().int().min(0).default(900),
  /** CLOUDFLARE C0 — capability probe result lifetime (probes cost one call each) */
  CLOUDFLARE_CAPABILITY_TTL_MS: z.coerce.number().int().min(0).default(5 * 60_000),
  /** CLOUDFLARE C3 — analytics queries scan far more than a config read, so they get
   *  their own wall-clock cap rather than the 10s REST one */
  CLOUDFLARE_GRAPHQL_TIMEOUT_MS: z.coerce.number().int().min(100).default(20_000),
  /** §16.2 provider predict: upstream wall-clock cap */
  MODEL_PREDICT_TIMEOUT_MS: z.coerce.number().int().min(100).default(30_000),
  MODEL_UPLOAD_MAX_BYTES: z.coerce.number().int().min(1).default(100 * 1024 * 1024),
  /**
   * PLAN_12 D0.2 — file and object-storage datasets. A dataset without a
   * connection is read into this process to be aggregated, so every one of
   * these is a ceiling on what one query may cost, not a tuning knob:
   * past them the read is REFUSED rather than silently truncated, because a
   * chart drawn from the first N rows of a file is a wrong answer, not a
   * partial one.
   */
  DATASET_UPLOAD_MAX_BYTES: z.coerce.number().int().min(1024).default(100 * 1024 * 1024),
  DATASET_FILE_MAX_ROWS: z.coerce.number().int().min(100).default(500_000),
  DATASET_FILE_MAX_COLUMNS: z.coerce.number().int().min(1).default(512),
  /** how long parsed rows are reused before the file is read and parsed again */
  DATASET_FILE_CACHE_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
  /** total rows held across every cached file — the process-wide ceiling */
  DATASET_FILE_CACHE_MAX_ROWS: z.coerce.number().int().min(1000).default(1_000_000),
  /**
   * Object-storage datasets carry a URI and a provider and NO credential — the
   * browser must never hold one. The operator supplies them per provider;
   * `minio` falls back to the platform's own S3_* configuration, which is the
   * common single-bucket deployment.
   */
  DATASET_S3_ENDPOINT: z.string().optional(),
  DATASET_S3_REGION: z.string().default('us-east-1'),
  DATASET_S3_ACCESS_KEY: z.string().optional(),
  DATASET_S3_SECRET_KEY: z.string().optional(),
  DATASET_R2_ENDPOINT: z.string().optional(),
  DATASET_R2_ACCESS_KEY: z.string().optional(),
  DATASET_R2_SECRET_KEY: z.string().optional(),
  /**
   * FEDERATED_QUERY Tier B — the DuckDB broker that aggregates file datasets and
   * joins across sources. One embedded instance per process, bounded HARD: a
   * dashboard panel must not be able to OOM the API. Memory past the limit
   * spills to the temp directory; a query past the timeout is interrupted.
   * `enable_external_access` is switched off and the configuration locked at
   * startup, so no statement can ever read a path or a URL.
   */
  ANALYTICS_DUCKDB_MEMORY_MB: z.coerce.number().int().min(64).default(1024),
  ANALYTICS_DUCKDB_THREADS: z.coerce.number().int().min(1).max(64).default(2),
  /** queries the broker runs at once; the rest wait in order */
  ANALYTICS_DUCKDB_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  ANALYTICS_DUCKDB_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  /** where the broker spills past its memory limit; defaults to the OS temp dir */
  ANALYTICS_DUCKDB_TEMP_DIR: z.string().optional(),
  /** §16.2 prediction log payload sampling: store inputs on every Nth prediction (PII) */
  MODEL_LOG_SAMPLE_EVERY: z.coerce.number().int().min(1).default(10),
  /** PLAN_9 N0 — chat wall-clock cap. Deliberately not MODEL_PREDICT_TIMEOUT_MS: a
   *  local 8B on CPU routinely runs past 30s on a long answer (PLAN_9_IMPLT G4). */
  ASSISTANT_CHAT_TIMEOUT_MS: z.coerce.number().int().min(100).default(120_000),
  /** PLAN_9 N1 — prior messages replayed into a turn (oldest are dropped, not summarized) */
  ASSISTANT_HISTORY_MESSAGES: z.coerce.number().int().min(2).max(200).default(20),
  /** PLAN_9 N3 — hard ceiling on rows any one read tool may return, whatever it was asked for */
  ASSISTANT_MAX_TOOL_RESULTS: z.coerce.number().int().min(1).max(1_000).default(100),
  /** PLAN_9 N3 — total tool-output bytes allowed into one turn's prompt */
  ASSISTANT_MAX_TOOL_OUTPUT_BYTES: z.coerce.number().int().min(1_000).default(24_000),
  /** PLAN_9 N3 — any single string in a tool result is truncated to this, with a marker */
  ASSISTANT_TOOL_STRING_LIMIT: z.coerce.number().int().min(100).default(2_000),
  /** PLAN_9 N4 — embedding calls batch many chunks, so they get their own cap */
  ASSISTANT_EMBED_TIMEOUT_MS: z.coerce.number().int().min(100).default(60_000),
  /** PLAN_9 N4 — chunks per embedding request; a local Ollama chokes well before a hosted API does */
  ASSISTANT_EMBED_BATCH: z.coerce.number().int().min(1).max(256).default(16),
  /** PLAN_9 N4 — target chunk size, in characters (~1 000 tokens at 4 chars/token) */
  ASSISTANT_CHUNK_CHARS: z.coerce.number().int().min(200).default(4_000),
  /** PLAN_9 N4 — characters repeated from the previous chunk so a definition split across a boundary survives */
  ASSISTANT_CHUNK_OVERLAP_CHARS: z.coerce.number().int().min(0).default(400),
  /** PLAN_9 N4 — total retrieved-context bytes allowed into one turn's prompt */
  ASSISTANT_MAX_CONTEXT_BYTES: z.coerce.number().int().min(1_000).default(16_000),
  /**
   * PLAN_9 N4 — where the repo-source indexer reads project docs from. Blank means
   * "no filesystem docs in this deployment": indexing then covers user notes only,
   * and says so rather than silently indexing nothing.
   */
  ASSISTANT_DOCS_DIR: z.string().default(''),
  /** PLAN_9 N4 — per-file ceiling; a doc past this is truncated, never partially skipped */
  ASSISTANT_DOC_MAX_BYTES: z.coerce.number().int().min(1_000).default(512 * 1024),
  /** PLAN_9 N5 — how often the conversation-retention sweep runs (workspaces that set a window) */
  ASSISTANT_RETENTION_INTERVAL_MS: z.coerce.number().int().min(60_000).default(6 * 3600_000),
  /** plan 18 page attachments: images + small docs, not datasets */
  PAGE_UPLOAD_MAX_BYTES: z.coerce.number().int().min(1).default(25 * 1024 * 1024),
  /** plan 18: autosaves within this window by the same author coalesce into one snapshot */
  PAGE_SNAPSHOT_INTERVAL_MS: z.coerce.number().int().min(0).default(10 * 60_000),
  /** plan 18: auto snapshots retained per page (manual ones are never pruned) */
  PAGE_VERSION_KEEP: z.coerce.number().int().min(1).default(50),
  /** plan 18: bounds page-document materialization cost on every save */
  PAGE_MAX_BLOCKS: z.coerce.number().int().min(1).default(5000),
  /** plan 18: attachment download token lifetime — the URL is persisted in block props */
  PAGE_ATTACHMENT_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(30 * 24 * 3600),
  /**
   * PLAN_6 A2 managed registry. Blank REGISTRY_SERVER = no managed registry:
   * Magic Deploy then refuses to provision rather than building an image that
   * can never be pulled. BYO registry (project secrets) keeps working either way.
   */
  REGISTRY_SERVER: z.string().default(''),
  REGISTRY_DRIVER: z.enum(['static', 'harbor']).default('static'),
  /** static driver: one account, per-workspace namespaces. harbor: admin used only to mint robots */
  REGISTRY_USERNAME: z.string().default(''),
  REGISTRY_PASSWORD: z.string().default(''),
  REGISTRY_HARBOR_API: z.string().default(''),
  /** namespace prefix — the tenant boundary in the image name */
  REGISTRY_NAMESPACE_PREFIX: z.string().default('ws-'),
  /**
   * PLAN_6 A5 domains + SSL. Blank issuer = no ACME: domains still route, and
   * their certificate state reads `unsupported` instead of pretending a
   * certificate is on its way that nothing will ever issue.
   */
  APP_ACME_CLUSTER_ISSUER: z.string().default(''),
  /**
   * docs/BARE_HOST.md T1 — which CA Fleet Agent hosts ask for nginx/Apache site
   * certificates. `letsencrypt-staging` issues untrusted certificates without the
   * production rate limits, for trying the flow on a test VM.
   */
  HOST_ACME_CA: z.enum(['letsencrypt', 'letsencrypt-staging']).default('letsencrypt'),
  /** ingressClassName for generated Ingresses — blank uses the cluster default */
  APP_INGRESS_CLASS: z.string().default(''),
  /** base interval of the DNS check sweep; per-domain backoff multiplies it */
  APP_DOMAIN_CHECK_INTERVAL_MS: z.coerce.number().int().min(10_000).default(60_000),
  /**
   * PLAN_6 A6: how often app runtime gauges (cpu / memory / instances /
   * restarts) are sampled into the shared metric datastream. This is the chart
   * resolution — lowering it costs one cluster read per environment per tick.
   */
  APP_METRIC_SAMPLE_INTERVAL_MS: z.coerce.number().int().min(15_000).default(60_000),
  /** §13.3 deploy driver: wall-clock cap on rollout watch / ssh script */
  DEPLOY_ROLLOUT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(5 * 60_000),
  /** §13.3 health-check monitor: single probe timeout */
  DEPLOY_PROBE_TIMEOUT_MS: z.coerce.number().int().min(100).default(5_000),
  DEPLOY_LOG_MAX_LINES: z.coerce.number().int().default(5000),
  /**
   * §14.1 agent push interval, advertised on register and on every socket `ready` — a
   * connected agent follows a change without re-enrolling. Each beat lists processes and
   * stats every container, so a shorter interval is paid on every host.
   */
  INFRA_AGENT_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
  /** §14.1 node goes `offline` when lastSeenAt is older than this (heartbeat timeout) — keep it ≥ 3 intervals */
  INFRA_HEARTBEAT_TIMEOUT_MS: z.coerce.number().int().min(5000).default(90_000),
  /** §14.1 SSH terminal session ticket lifetime — WS must connect within it */
  INFRA_TERMINAL_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).default(120),
  /** §14.1 command channel entry TTL (commands queued in Redis for the agent poll) */
  INFRA_COMMAND_TTL_SECONDS: z.coerce.number().int().min(5).max(600).default(60),
  /** PLAN_2 §3.2 per-command execution budget when the caller does not set one */
  INFRA_COMMAND_DEFAULT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(30_000),
  /** PLAN_2 §3.2 envelope validity — the agent refuses a command issued longer ago than this */
  INFRA_COMMAND_EXPIRY_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  /** grace past expiry before the sweep settles a command as `timeout` */
  INFRA_COMMAND_GRACE_MS: z.coerce.number().int().min(0).default(30_000),
  /** inline stdout/stderr cap on a command result; larger transcripts go to object storage */
  INFRA_COMMAND_OUTPUT_MAX_BYTES: z.coerce.number().int().min(1024).default(64 * 1024),
  /** PLAN_2 §2.3 node client credential lifetime — short-lived, agent rotates before expiry */
  INFRA_CREDENTIAL_TTL_SECONDS: z.coerce.number().int().min(300).default(7 * 24 * 3600),
  /** window for the agent to answer the WS nonce challenge before the socket is dropped */
  INFRA_HANDSHAKE_TTL_SECONDS: z.coerce.number().int().min(2).max(120).default(10),
  /** WS keepalive ping; a peer that misses one round is treated as half-open and terminated */
  INFRA_AGENT_WS_PING_MS: z.coerce.number().int().min(1000).default(20_000),
  /** per-socket inbound frame budget: sustained rate and burst (PLAN_2 P1 rate limits) */
  INFRA_AGENT_WS_RATE_PER_SECOND: z.coerce.number().min(0.1).default(20),
  INFRA_AGENT_WS_BURST: z.coerce.number().int().min(1).default(60),
  /** single-frame cap — a metric/log batch far above this is a bug or an attack */
  INFRA_AGENT_WS_MAX_PAYLOAD_BYTES: z.coerce.number().int().min(1024).default(2 * 1024 * 1024),
  /** outbound buffer ceiling before the socket is dropped rather than buffered into the heap */
  INFRA_AGENT_WS_MAX_BUFFER_BYTES: z.coerce.number().int().min(1024).default(4 * 1024 * 1024),
  /** DATADOG_IMPLT_2 O5: how often running agent rollouts are advanced */
  AGENT_ROLLOUT_TICK_MS: z.coerce.number().int().min(1000).default(15_000),
  /** oldest agent that can upgrade itself — anything below has no `agent-upgrade` handler */
  AGENT_UPGRADE_MIN_VERSION: z.string().default('2.5.0'),
  /**
   * docs/BARE_HOST.md B0 — how long the one-time join token minted for a server Ibrahim
   * creates keeps working. Short on purpose: it rides in cloud-init user-data.
   */
  INFRA_ONBOARDING_TOKEN_TTL_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(60),
  /** presigned binary URL lifetime inside an `agent-upgrade` command */
  AGENT_RELEASE_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(24 * 3600).default(900),
  /**
   * Local `agent-go/dist` served by the one-line installer (`GET /agent/install.sh`,
   * `/agent/download/:os/:arch`) when object storage holds no published release — a dev
   * plane or a single-box install without S3. Blank = object storage only.
   */
  AGENT_DIST_DIR: z.string().default(''),
  /** PLAN_2 P5: fleet shedding tick interval — the per-node dwell timers do the real pacing */
  SHEDDING_TICK_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
  /** a metric point older than this is "no data" — the controller idles rather than shedding blind */
  SHEDDING_METRIC_STALE_MS: z.coerce.number().int().min(1000).default(5 * 60_000),
  /** how long a shed/restore waits for the host to answer before the stack is left unchanged */
  SHEDDING_COMMAND_WAIT_SECONDS: z.coerce.number().int().min(1).max(600).default(20),
  /** PLAN_2 P6: inline file-browser read cap — larger reads go through a presigned transfer */
  INFRA_FILE_INLINE_MAX_BYTES: z.coerce.number().int().min(1024).default(1024 * 1024),
  /** how long a file-* browser command waits for the agent before the route gives up */
  INFRA_FILE_COMMAND_WAIT_SECONDS: z.coerce.number().int().min(1).max(600).default(30),
  /** multipart part size for chunked transfers — S3 requires >= 5 MiB on all but the last part */
  INFRA_TRANSFER_PART_SIZE_BYTES: z.coerce.number().int().min(5 * 1024 * 1024).default(8 * 1024 * 1024),
  INFRA_TRANSFER_MAX_BYTES: z.coerce.number().int().min(1024).default(5 * 1024 * 1024 * 1024),
  /** presigned URL lifetime — long enough to survive a resumed upload, short enough to expire */
  INFRA_TRANSFER_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(24 * 3600).default(3600),
  /** PLAN_4 P1: ceiling on a single specification document (raw blob lives in Postgres) */
  API_CATALOG_MAX_BYTES: z.coerce.number().int().min(1024).default(5 * 1024 * 1024),
  /** how long a url/git spec fetch may take before the import gives up */
  API_CATALOG_FETCH_TIMEOUT_MS: z.coerce.number().int().min(100).default(15_000),
  /** PLAN_5 K0: how long a resolved KubeConfig is reused before it is rebuilt from source */
  K8S_CLIENT_CACHE_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
  /** KUBERNETES.md §9: the helm binary — used ONLY to render (`template`/`show`), never to reach a cluster or a repository */
  HELM_BIN: z.string().default('helm'),
  /** ceiling on a downloaded chart archive — a repository cannot make the server buffer an arbitrary file */
  HELM_CHART_MAX_BYTES: z.coerce.number().int().min(1024).default(20 * 1024 * 1024),
  HELM_RENDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
  /** cluster health probe cadence — the fleet dashboard reads the newest snapshot, not the API server */
  K8S_HEALTH_INTERVAL_SECONDS: z.coerce.number().int().min(15).max(3600).default(60),
  /** K1 poll-sync cadence for the resource cache. Watch/informers stay off until a dedicated worker exists (§8). */
  K8S_SYNC_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(3600).default(120),
  /** per (cluster, kind) ceiling on cached objects — a runaway namespace must not become a runaway table */
  K8S_SYNC_MAX_ITEMS_PER_KIND: z.coerce.number().int().min(50).max(20_000).default(2000),
  /** health snapshots older than this are trimmed by the probe that writes the newest one */
  K8S_HEALTH_RETENTION_HOURS: z.coerce.number().int().min(1).max(24 * 90).default(72),
  /** ceiling on a single log read — the UI tails, it does not archive */
  K8S_LOG_MAX_BYTES: z.coerce.number().int().min(1024).default(2 * 1024 * 1024),
  /** PLAN_5 K2: how long an exec/kubectl session ticket stays redeemable before the socket must open */
  K8S_EXEC_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).default(120),
  // ---- PLAN_7 T0/T1: telemetry data plane -------------------------------------------
  /**
   * Register the ingest routes on the API process as well. Dev/test run one process;
   * production runs `src/ingest.ts` on its own port so an ingest flood degrades to a
   * queue backlog instead of a 500 on /applications (PLAN_7_IMPLT §0, D5).
   */
  INGEST_INLINE: envFlag(process.env.NODE_ENV !== 'production'),
  /** port the standalone ingest entrypoint binds — 4318 is the OTLP/HTTP convention */
  INGEST_PORT: z.coerce.number().default(4318),
  /**
   * DATADOG_IMPLT_2 O1: the OTLP/gRPC receiver, started by the ingest process (and by
   * the API process while INGEST_INLINE is on). 4317 is the OTLP/gRPC convention.
   */
  INGEST_GRPC_ENABLED: envFlag(true),
  INGEST_GRPC_PORT: z.coerce.number().int().min(0).max(65535).default(4317),
  /** PEM paths; both or neither. Without them the receiver is plaintext behind a TLS proxy */
  INGEST_GRPC_TLS_CERT: z.string().optional(),
  INGEST_GRPC_TLS_KEY: z.string().optional(),
  /**
   * Public OTLP/gRPC endpoint shown to exporters. Blank = the ingest host on
   * INGEST_GRPC_PORT; a proxy that terminates gRPC elsewhere sets it explicitly.
   */
  TELEMETRY_INGEST_GRPC_URL: z.string().default(''),
  /** queue depth past which ingest answers 429 + Retry-After instead of enqueuing */
  TELEMETRY_QUEUE_MAX: z.coerce.number().int().min(100).default(50_000),
  /** documents per queue job — a larger POST is split across several jobs */
  TELEMETRY_BATCH_MAX_DOCS: z.coerce.number().int().min(100).default(5_000),
  /**
   * P1 telemetry durability. A job retries with exponential backoff (from
   * TELEMETRY_JOB_BACKOFF_MS) capped at TELEMETRY_JOB_BACKOFF_MAX_MS, so the defaults
   * ride out an ES outage of roughly 3h before the batch goes to the S3/MinIO DLQ.
   */
  TELEMETRY_JOB_ATTEMPTS: z.coerce.number().int().min(1).max(10_000).default(200),
  TELEMETRY_JOB_BACKOFF_MS: z.coerce.number().int().min(100).default(2_000),
  TELEMETRY_JOB_BACKOFF_MAX_MS: z.coerce.number().int().min(1_000).default(60_000),
  /** object-key prefix for dead-lettered batches (final failures + per-doc rejects) */
  TELEMETRY_DLQ_PREFIX: z.string().default('telemetry-dlq'),
  /** shed ingest once Redis used_memory passes this fraction of maxmemory (0 disables) */
  TELEMETRY_REDIS_MEMORY_SHED_RATIO: z.coerce.number().min(0).max(1).default(0.8),
  /** absolute used_memory ceiling, used when Redis reports maxmemory=0 (0 disables) */
  TELEMETRY_REDIS_MAX_BYTES: z.coerce.number().int().min(0).default(0),
  /** ingest token → tenant cache: positive TTL, negative TTL, max entries */
  TELEMETRY_TOKEN_CACHE_TTL_MS: z.coerce.number().int().min(0).default(30_000),
  TELEMETRY_TOKEN_CACHE_NEGATIVE_TTL_MS: z.coerce.number().int().min(0).default(5_000),
  TELEMETRY_TOKEN_CACHE_MAX: z.coerce.number().int().min(1).default(10_000),
  /** ceiling on one ingest request body (gzip is measured after inflation) */
  TELEMETRY_BODY_MAX_BYTES: z.coerce.number().int().min(1024).default(16 * 1024 * 1024),
  /** a timestamp further from now than this is flagged `late`, never dropped */
  TELEMETRY_MAX_SKEW_MS: z.coerce.number().int().min(60_000).default(24 * 3600_000),
  /**
   * Where collectors ship telemetry. Blank = PUBLIC_URL, which is correct while
   * INGEST_INLINE is on; a split deployment sets this to the ingest host explicitly.
   */
  TELEMETRY_INGEST_URL: z.string().default(''),
  /** T1: host paths the agent writes collector config and buffers into */
  TELEMETRY_COLLECTOR_CONFIG_DIR: z.string().default('/etc/ibrahim/collectors'),
  TELEMETRY_COLLECTOR_STATE_DIR: z.string().default('/var/lib/ibrahim/collectors'),
  /** bounded on-disk buffer per collector — a week-long outage drops the oldest chunk */
  TELEMETRY_BUFFER_LIMIT: z.string().default('1G'),
  /**
   * T2 live tail: sampled lines per second, per workspace, onto the realtime hub.
   * The tail is a view — dropping past this costs a watcher scrollback, never a
   * document, because the durable copy went to Elasticsearch through the queue.
   * 0 disables the tail entirely.
   */
  TELEMETRY_TAIL_MAX_PER_SECOND: z.coerce.number().int().min(0).default(50),
  // ---- DATADOG_IMPLT_2 O2: ingest guards ---------------------------------------------
  /**
   * Refuse over-limit ingest with 429. Off by default — release 1 ships the counters,
   * the settings page and the "would have refused" tally; release 2 turns this on
   * (the counters-before-enforcement rule, MULTI_TENANT T1.6).
   */
  TELEMETRY_ENFORCE_LIMITS: envFlag(false),
  /** defaults for a workspace whose `workspace_limits` column is null. 0 = unlimited */
  TELEMETRY_DEFAULT_BYTES_PER_DAY: z.coerce.number().int().min(0).default(10 * 1024 ** 3),
  TELEMETRY_DEFAULT_RECORDS_PER_SECOND: z.coerce.number().int().min(0).default(20_000),
  /** bytes/s has no per-workspace column: it protects the ingest process, not a plan */
  TELEMETRY_DEFAULT_BYTES_PER_SECOND: z.coerce.number().int().min(0).default(32 * 1024 ** 2),
  TELEMETRY_DEFAULT_METRIC_SERIES_PER_DAY: z.coerce.number().int().min(0).default(100_000),
  /** a token bucket holds this many seconds of the rate, so a burst after idle is not refused */
  TELEMETRY_RATE_BURST_SECONDS: z.coerce.number().int().min(1).max(3600).default(10),
  /** attribute bounds per document: excess keys dropped, long values clipped, both named in `_truncated` */
  TELEMETRY_MAX_ATTRIBUTES: z.coerce.number().int().min(8).default(128),
  TELEMETRY_MAX_ATTRIBUTE_BYTES: z.coerce.number().int().min(64).default(8 * 1024),
  /** metric names tracked per workspace per day; names past it share one `__overflow__` estimate */
  TELEMETRY_CARDINALITY_MAX_METRICS: z.coerce.number().int().min(10).default(2_000),
  /** a label needs at least this many distinct values before it is proposed for dropping */
  TELEMETRY_CARDINALITY_SUSPECT_MIN: z.coerce.number().int().min(2).default(100),
  /** how long a process trusts its copy of a workspace's limits and drop rules */
  TELEMETRY_LIMITS_CACHE_MS: z.coerce.number().int().min(0).default(30_000),
  /**
   * DATADOG_IMPLT_2 O7 — the query guard. A telemetry search / histogram / facet request must
   * carry a time range no wider than its signal's ceiling; each workspace runs at most
   * TELEMETRY_QUERY_CONCURRENCY reads at once; every Elasticsearch read is bounded by the timeout.
   */
  TELEMETRY_QUERY_MAX_RANGE_LOGS: z.string().regex(/^\d+(s|m|h|d|w)$/).default('7d'),
  TELEMETRY_QUERY_MAX_RANGE_TRACES: z.string().regex(/^\d+(s|m|h|d|w)$/).default('7d'),
  TELEMETRY_QUERY_MAX_RANGE_EVENTS: z.string().regex(/^\d+(s|m|h|d|w)$/).default('90d'),
  /** docs/ANALYTICS.md R2 — the widest window a real-user (RUM) read may span; matches the default retention */
  TELEMETRY_QUERY_MAX_RANGE_RUM: z.string().regex(/^\d+(s|m|h|d|w)$/).default('30d'),
  TELEMETRY_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  TELEMETRY_QUERY_CONCURRENCY: z.coerce.number().int().min(1).default(8),
  /**
   * docs/CLICKHOUSE.md §5.5 — off is lint mode: a query bar entry IQL refuses still runs through
   * `query_string` and is counted (`telemetry.iql.unsupported`). On, it is a 400 `invalid_query`
   * with a `reason`. Switch on only once `npm run iql:audit` reports nothing.
   */
  TELEMETRY_IQL_STRICT: envFlag(false),
  // ---- DATADOG_IMPLT_2 O3: retention + sampling -------------------------------------
  /**
   * Data stream lifecycle retention per signal (Elasticsearch ≥ 8.14). An ES duration —
   * `30d`, `12h` — or blank to keep forever. Applied to the index templates AND to
   * streams that already exist, because a template change never reaches an existing one.
   */
  TELEMETRY_RETENTION_LOGS: esRetention.default('30d'),
  TELEMETRY_RETENTION_TRACES: esRetention.default('14d'),
  TELEMETRY_RETENTION_METRICS: esRetention.default('90d'),
  EVENTS_RETENTION: esRetention.default('90d'),
  /** docs/ANALYTICS.md §7.7 — real-user monitoring events (`ibrahim-rum`) */
  TELEMETRY_RETENTION_RUM: esRetention.default('30d'),
  /**
   * docs/ANALYTICS.md §7.9 — RUM limits per APPLICATION (not per workspace: one busy app
   * must not starve its siblings). `rum_app_settings` columns override them; 0 = unlimited.
   * Enforcement follows TELEMETRY_ENFORCE_LIMITS: off counts `would_refuse` and admits.
   */
  RUM_DEFAULT_EVENTS_PER_DAY: z.coerce.number().int().min(0).default(2_000_000),
  RUM_DEFAULT_EVENTS_PER_SECOND: z.coerce.number().int().min(0).default(200),
  RUM_RATE_BURST: z.coerce.number().int().min(1).default(1_000),
  /** per client IP (truncated, hashed, never stored) per minute — a single browser never needs this many */
  RUM_IP_EVENTS_PER_MINUTE: z.coerce.number().int().min(0).default(1_200),
  /** how far a client clock may disagree with ours before its timestamp is replaced and flagged */
  RUM_MAX_CLOCK_SKEW_MS: z.coerce.number().int().min(0).default(5 * 60_000),
  /**
   * docs/ANALYTICS.md R4 §7.9 — session replay limits per application. Replay quotas are
   * ENFORCED regardless of TELEMETRY_ENFORCE_LIMITS: replay is opt-in per app with no traffic
   * to protect on rollout, and its cost is bytes in object storage. 0 = unlimited.
   */
  RUM_DEFAULT_REPLAY_SESSIONS_PER_DAY: z.coerce.number().int().min(0).default(2_000),
  RUM_DEFAULT_REPLAY_BYTES_PER_DAY: z.coerce.number().int().min(0).default(5 * 1024 ** 3),
  /** one uploaded segment, compressed */
  RUM_REPLAY_SEGMENT_MAX_BYTES: z.coerce.number().int().min(1024).default(1024 * 1024),
  /** one session's recording in total — the SDK stops at the same line and says so */
  RUM_REPLAY_SESSION_MAX_BYTES: z.coerce.number().int().min(1024).default(20 * 1024 * 1024),
  RUM_REPLAY_SESSION_MAX_MS: z.coerce.number().int().min(60_000).default(30 * 60_000),
  /** recordings older than this are deleted by the sweep (and should be by a bucket lifecycle rule) */
  RUM_REPLAY_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  RUM_REPLAY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(60_000).default(6 * 3_600_000),
  /**
   * O3b: the log retention tiers a workspace can be placed on (`workspace_limits.log_retention_tier`).
   * Each is one `ibrahim-logs-<tier>` stream with that retention — bounded, never a stream per tenant.
   */
  TELEMETRY_LOG_RETENTION_TIERS: z
    .string()
    .default('7d,30d,90d')
    .refine((v) => v.split(',').every((t) => !t.trim() || RETENTION_RE.test(t.trim())), 'tiers are ES durations, e.g. 7d,30d,90d'),
  /**
   * PLAN_7 T4 — how often the discovery window is drained into `telemetry_services`,
   * and (in the ingest worker) how long one observed service is suppressed before it
   * is written to the window again. One value on purpose: suppressing for longer than
   * the flush interval would drop a service out of the rollup between two flushes.
   */
  TELEMETRY_DISCOVERY_INTERVAL_MS: z.coerce.number().int().min(5_000).default(30_000),
  /**
   * PLAN_7 T5 — the Windows feature flag (PLAN_7 §55.18). Off by default: Linux and
   * Kubernetes are where the users are, and a half-exercised Windows path enrolling
   * silently is worse than one that says "not yet" at the door.
   */
  AGENT_WINDOWS_ENABLED: envFlag(false),
  /** T5: Windows has no /etc — the rendered files and buffers go under ProgramData. */
  TELEMETRY_COLLECTOR_CONFIG_DIR_WINDOWS: z.string().default('C:/ProgramData/ibrahim/collectors'),
  TELEMETRY_COLLECTOR_STATE_DIR_WINDOWS: z.string().default('C:/ProgramData/ibrahim/collector-state'),
  LOG_LEVEL: z.string().default('info'),
  PUBLIC_URL: z.string().default('http://localhost:3000'),
  // ---- IBRAHIM_RUNTIME Phase 1: public data plane (`/x/*`, `/m/*`) -------------------
  /**
   * Serve the public runtimes from the API process as well. On by default everywhere —
   * unlike INGEST_INLINE — because turning it off before the proxy routes `/x/*` and
   * `/m/*` to `src/runtime.ts` would drop every customer endpoint on a routine deploy.
   * Production sets it to 0 as the last step of the cutover (IBRAHIM_RUNTIME.md §5).
   */
  RUNTIME_INLINE: envFlag(true),
  /** port the standalone runtime entrypoint binds */
  RUNTIME_PORT: z.coerce.number().default(3004),
  /**
   * Public origin of the runtime. Blank = PUBLIC_URL, which is correct while the API
   * serves the runtimes itself. A split deployment points this at a separate
   * registrable domain so user-authored responses never share an origin with the
   * session cookie.
   */
  RUNTIME_PUBLIC_URL: z.string().default(''),
  /** requests per second per mock server (fixed 1s window); 0 disables the limit */
  MOCK_RATE_LIMIT_RPS: z.coerce.number().int().min(0).max(100_000).default(50),
  /**
   * PLAN_10 Phase 8 — the browser diagnostics door. `bodyLimit` is the hard stop
   * Fastify enforces before the payload is ever parsed; the schema's own caps
   * (500 console lines, 300 requests, a 4 MB screenshot data URL) sit inside it.
   * A hostile page holds an ingest token, so this is a real boundary, not a
   * courtesy.
   */
  SUPPORT_DIAGNOSTIC_MAX_BYTES: z.coerce.number().int().min(64 * 1024).max(64 * 1024 * 1024).default(8 * 1024 * 1024),
  /**
   * Redacted evidence payloads larger than this are written to object storage and
   * the row keeps a bounded excerpt. Separating evidence from transactional case
   * data is PLAN_10 §41.10 — a report from a chatty page is read rarely and never
   * queried into, so it has no business inflating every `select *` on the case.
   */
  SUPPORT_EVIDENCE_INLINE_MAX_BYTES: z.coerce.number().int().min(16 * 1024).max(8 * 1024 * 1024).default(256 * 1024),
  /** requests per minute, per ingest token, on the browser diagnostics door */
  SUPPORT_DIAGNOSTIC_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(120),
  /** requests per minute, per caller, on the case AI routes — each one costs a model call */
  SUPPORT_AI_RATE_LIMIT: z.coerce.number().int().min(1).max(1_000).default(20),
  /** how often the support retention sweep runs */
  SUPPORT_RETENTION_INTERVAL_MS: z.coerce.number().int().min(60_000).default(6 * 3600 * 1000),
  /**
   * PLAN_10 Phase 7 — where the *browser* reaches the frontend. The customer
   * portal's sign-in link is clicked in an email client, so it has to be an
   * absolute URL to the web app, not to this API. Defaults to the first
   * configured CORS origin's usual dev host.
   */
  PORTAL_URL: z.string().default('http://localhost:3003'),
  /**
   * Where a human opens the web app. `PUBLIC_URL` is THIS API's origin (webhooks,
   * agent sockets, OIDC callbacks); a link a person clicks in Slack or an email —
   * an alert, a shared dashboard — must land on the frontend instead. Blank =
   * PORTAL_URL, which is the same web app.
   */
  WEB_URL: z.string().default(''),
  SESSION_TTL_SECONDS: z.coerce.number().default(7 * 24 * 3600),
  REALTIME_HEARTBEAT_MS: z.coerce.number().int().min(50).default(15_000),
  REALTIME_TICKET_TTL_SECONDS: z.coerce.number().int().min(1).default(60),
  COOKIE_SECRET: z.string().default('dev-cookie-secret-change-me'),
  /**
   * SameSite on the session cookies (`ibrahim_sid`, `ibrahim_portal_sid`). `lax` is
   * right while the UI and the API share a site (localhost:3003 → localhost:3000,
   * or app.example.com → api.example.com). When they are on DIFFERENT registrable
   * domains (ibrahim.ruziz.my → api.recal.my) the browser drops a Lax cookie from
   * every fetch, login "works" and the next request is a 401 — set `none`. `none`
   * forces `Secure`, because browsers refuse SameSite=None over plain http.
   */
  COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  /**
   * Force the session cookie's Secure flag. Unset = Secure in production. `0` is for a
   * plain-HTTP self-hosted install (install.sh without a domain): browsers drop a Secure
   * cookie sent over http://, so login would succeed and every next request 401. Ignored
   * when COOKIE_SAME_SITE=none, which always needs Secure.
   */
  COOKIE_SECURE: z.enum(['0', '1']).optional(),
  /** Allowed browser origins for credentialed CORS (comma-separated). Exact origins only — no '*' with credentials. */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://localhost:3003')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
  /**
   * Bearer token `/metrics` demands. Unset, the endpoint answers loopback only in dev
   * and is refused outright in production: a Prometheus dump names every route and
   * exposes heap and event-loop shape, so reaching it is always a deliberate act.
   */
  METRICS_TOKEN: z.string().optional(),
  /**
   * The service's own tracing (src/otel.ts). Standard OTel names, read by the SDK
   * straight from process.env — declared here so they are documented and validated.
   * Tracing is off unless an endpoint (or OTEL_TRACES_EXPORTER) is set; the service
   * name defaults to `ibrahim-<PROCESS_ROLE>`. Load with `node --import ./dist/otel.js`.
   */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  OTEL_SERVICE_NAME: z.string().optional(),
  OTEL_SDK_DISABLED: z.string().optional(),
  /** Self-serve signup. Off → `/auth/register` is refused and accounts arrive by invite. */
  ALLOW_REGISTRATION: envFlag(true),
  /** Gate `/api/v1/openapi.json` behind auth in production (the schema names every route). */
  PUBLIC_OPENAPI: envFlag(false),
  /**
   * Routes marked `requireIdempotency` (infra/money creates) refuse a mutating request
   * without an Idempotency-Key with 428. Off until every client (web, CLI, MCP) sends one;
   * while off, a missing key is only logged at debug.
   */
  IDEMPOTENCY_ENFORCE: envFlag(false),
  /**
   * Remote MCP OAuth bridge for ChatGPT-style plugin clients. These are a
   * predefined OAuth client; set them in production to the values shown by the
   * connector UI. Redirect URIs are comma-separated exact matches.
   */
  MCP_OAUTH_CLIENT_ID: z.string().default('ibrahim-mcp-dev'),
  MCP_OAUTH_CLIENT_SECRET: z.string().default('dev-mcp-secret-change-me'),
  MCP_OAUTH_REDIRECT_URIS: z
    .string()
    .default('http://localhost:9999/callback,https://chatgpt.com/connector_platform_oauth_redirect')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
  /**
   * Which product this process is. `selfhosted` is one organisation running its own
   * copy: who may sign in is their identity provider's decision (`AUTH_OIDC_*`).
   * `cloud` is the hosted service, where strangers sign up — the only place the
   * public Google / GitHub sign-in below belongs. Read through `isCloud`.
   */
  DEPLOYMENT_MODE: z.enum(['selfhosted', 'cloud']).default('selfhosted'),
  /** Cloud only — ignored on a self-hosted deployment even when set. */
  OIDC_GOOGLE_CLIENT_ID: z.string().optional(),
  OIDC_GOOGLE_CLIENT_SECRET: z.string().optional(),
  OIDC_GITHUB_CLIENT_ID: z.string().optional(),
  OIDC_GITHUB_CLIENT_SECRET: z.string().optional(),
  /**
   * Single sign-on against ONE OpenID Connect provider for the whole deployment —
   * Keycloak, Authentik, Okta, Entra, Zitadel. Everything is read from the
   * environment so a self-hosted install is configured the way it is deployed;
   * `modules/auth/sso.ts` is the only reader.
   *
   * `AUTH_OIDC_ISSUER` is normally the only address needed: the endpoints come from
   * `<issuer>/.well-known/openid-configuration`. The four `_URL` overrides exist for
   * a provider with no discovery document, and each one wins over discovery.
   */
  AUTH_OIDC_ENABLED: envFlag(false),
  /** The label on the sign-in button. */
  AUTH_OIDC_NAME: z.string().default('SSO'),
  AUTH_OIDC_ISSUER: z.string().default(''),
  AUTH_OIDC_CLIENT_ID: z.string().default(''),
  AUTH_OIDC_CLIENT_SECRET: z.string().default(''),
  AUTH_OIDC_SCOPES: z.string().default('openid email profile'),
  AUTH_OIDC_AUTH_URL: z.string().default(''),
  AUTH_OIDC_TOKEN_URL: z.string().default(''),
  AUTH_OIDC_USERINFO_URL: z.string().default(''),
  AUTH_OIDC_LOGOUT_URL: z.string().default(''),
  /** Off → an account must already exist (matched by email) before SSO can open it. */
  AUTH_OIDC_ALLOW_SIGNUP: envFlag(true),
  /**
   * An account is matched to, or created from, the provider's email only when the
   * provider says that address is verified. Turn this on ONLY for a realm where no
   * user can set their own email: with self-registration open, it lets anyone sign
   * in as whichever existing account's address they type.
   */
  AUTH_OIDC_TRUST_UNVERIFIED_EMAIL: envFlag(false),
  /**
   * Slug of the workspace every SSO user joins. Blank = each new user gets a
   * workspace of their own (what Google/GitHub sign-in does), and the role mapping
   * below has no workspace to apply to.
   */
  AUTH_OIDC_DEFAULT_WORKSPACE: z.string().default(''),
  /** Dot path to the roles in the token, e.g. `realm_access.roles` or `groups`. */
  AUTH_OIDC_ROLE_CLAIM: z.string().default(''),
  /** Comma-separated provider roles that map to each workspace role. */
  AUTH_OIDC_ROLE_ADMIN: z.string().default(''),
  AUTH_OIDC_ROLE_EDITOR: z.string().default(''),
  AUTH_OIDC_ROLE_VIEWER: z.string().default(''),
  /** The role when nothing matched. Blank = refuse the sign-in instead. */
  AUTH_OIDC_ROLE_DEFAULT: z.enum(['', 'admin', 'editor', 'viewer']).default('viewer'),
  /** Re-apply the mapped role on every sign-in. Off → it is set once, on joining. */
  AUTH_OIDC_ROLE_SYNC: envFlag(true),
  /** The login page goes straight to the provider instead of showing a form. */
  AUTH_OIDC_AUTO_LOGIN: envFlag(false),
  /** Off → `/auth/login` and `/auth/register` are refused; ignored while no provider is configured. */
  AUTH_PASSWORD_LOGIN: envFlag(true),

  // ---- P1 reliability: platform Postgres retention, beacon buffer, query cache, ES tiers ----
  /**
   * Days each append-only platform table keeps rows; 0 = keep forever. Audit is a
   * compliance trail, so its default is long and 0 is honoured as "never delete".
   */
  RETENTION_AUDIT_LOGS_DAYS: z.coerce.number().int().min(0).default(365),
  RETENTION_ANALYTICS_EVENTS_DAYS: z.coerce.number().int().min(0).default(90),
  RETENTION_INFRA_COMMAND_RESULTS_DAYS: z.coerce.number().int().min(0).default(30),
  RETENTION_PENTEST_EXCHANGES_DAYS: z.coerce.number().int().min(0).default(30),
  RETENTION_SHEDDING_EVENTS_DAYS: z.coerce.number().int().min(0).default(30),
  RETENTION_APP_DEPLOY_EVENTS_DAYS: z.coerce.number().int().min(0).default(180),
  /** terminal-state workflow and pipeline runs only; a queued/running run is never swept */
  RETENTION_RUNS_DAYS: z.coerce.number().int().min(0).default(90),
  /** the newest N runs of each workflow / pipeline project survive however old they are */
  RETENTION_RUNS_KEEP_LATEST: z.coerce.number().int().min(0).default(20),
  /** rows per DELETE statement — small enough that one batch never holds locks for long */
  RETENTION_BATCH_SIZE: z.coerce.number().int().min(100).max(100_000).default(5000),
  /** batches per table per sweep — the sweep resumes on the next tick rather than running all night */
  RETENTION_MAX_BATCHES: z.coerce.number().int().min(1).default(200),
  RETENTION_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120_000),
  RETENTION_INTERVAL_MS: z.coerce.number().int().min(60_000).default(24 * 3600 * 1000),
  /** pageview beacons are buffered in a Redis list and drained by the worker in multi-row INSERTs */
  ANALYTICS_BEACON_BUFFER_MAX: z.coerce.number().int().min(100).default(200_000),
  ANALYTICS_BEACON_FLUSH_MS: z.coerce.number().int().min(1000).default(5000),
  /** max 5000: the drain moves a batch with one Lua `unpack` */
  ANALYTICS_BEACON_BATCH: z.coerce.number().int().min(10).max(5000).default(1000),
  /** shared Redis query-result cache for dashboard panels / viz / ES histograms; 0 disables */
  QUERY_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(30),
  /** a result serialising larger than this is served but not cached */
  QUERY_CACHE_MAX_BYTES: z.coerce.number().int().min(1024).default(1024 * 1024),
  /**
   * Opt-in ILM storage tiers for the platform event store. Setting either makes the
   * event store use ILM even on a cluster with data stream lifecycle (DSL has no tiers).
   * Warm: readonly + forcemerge + shrink after this age. Cold: searchable snapshot in
   * ES_ILM_SNAPSHOT_REPO (needs an enterprise licence). Blank = off.
   */
  ES_ILM_WARM_AFTER: z.string().default(''),
  ES_ILM_COLD_AFTER: z.string().default(''),
  ES_ILM_SNAPSHOT_REPO: z.string().default(''),
  /** off → disable the implicit data-tier `migrate`, for clusters with no warm/cold nodes */
  ES_ILM_TIER_ALLOCATION: envFlag(true),
  /**
   * Snapshot repository for the platform event store, registered at boot when a bucket is
   * set. The S3 CREDENTIALS are never here: they live in the Elasticsearch keystore
   * (`s3.client.<client>.access_key` / `secret_key`), so they never cross the wire. Blank
   * bucket = register nothing (an existing repository named ES_SNAPSHOT_REPO is still used).
   */
  ES_SNAPSHOT_REPO: z.string().default('ibrahim-s3'),
  ES_SNAPSHOT_S3_BUCKET: z.string().default(''),
  ES_SNAPSHOT_S3_BASE_PATH: z.string().default('ibrahim'),
  /** the keystore client name: `s3.client.<this>.*` */
  ES_SNAPSHOT_S3_CLIENT: z.string().default('default'),
  /**
   * SLM backup of every `ibrahim-*` stream into ES_SNAPSHOT_REPO. A Quartz cron
   * (`0 30 1 * * ?` = 01:30 UTC nightly); blank = no backup policy. Works on a Basic licence.
   */
  ES_SLM_SCHEDULE: z.string().default(''),
  /** how long a snapshot is kept (SLM requires one); max count still caps it */
  ES_SLM_EXPIRE_AFTER: z.string().trim().regex(RETENTION_RE, 'an ES duration like 365d').default('365d'),
  ES_SLM_MIN_COUNT: z.coerce.number().int().min(1).default(5),
  ES_SLM_MAX_COUNT: z.coerce.number().int().min(1).default(400),
})

export type Config = z.infer<typeof envSchema>

export const config: Config = envSchema.parse(process.env)

export const isProd = config.NODE_ENV === 'production'
export const isTest = config.NODE_ENV === 'test'
/** The hosted service, as opposed to one organisation's own copy — see DEPLOYMENT_MODE. */
export const isCloud = (): boolean => config.DEPLOYMENT_MODE === 'cloud'

/**
 * The one set of attributes every session cookie is written with. `none` implies
 * `secure` regardless of NODE_ENV: a SameSite=None cookie without Secure is never
 * stored, so honouring the env's `lax`-era `secure: isProd` would silently disable
 * login on the exact deployment that asked for `none`.
 */
export function sessionCookieOptions() {
  const sameSite = config.COOKIE_SAME_SITE
  return {
    path: '/',
    httpOnly: true,
    sameSite,
    secure: sameSite === 'none' ? true : config.COOKIE_SECURE ? config.COOKIE_SECURE === '1' : isProd,
  } as const
}

/** Resolved bind interface — see HOST above for why the dev default is loopback. */
export const bindHost = config.HOST ?? (isProd ? '0.0.0.0' : '127.0.0.1')

/**
 * Base URL collectors POST telemetry to (PLAN_7 T1 rendered config). Never the
 * query proxy and never a data_sources row — platform telemetry has its own path.
 * Ingest routes are mounted under /api/v1 like every other route, so the prefix is
 * appended here — TELEMETRY_INGEST_URL / PUBLIC_URL stay host-only.
 */
export const telemetryIngestUrl = (): string =>
  `${(config.TELEMETRY_INGEST_URL || config.PUBLIC_URL).replace(/\/$/, '')}/api/v1`

/**
 * DATADOG_IMPLT_2 O1 — the OTLP/gRPC endpoint an exporter dials, or null when the
 * receiver is off. Derived from the ingest host unless set: the scheme follows OUR
 * listener (TLS configured ⇒ https), not PUBLIC_URL's, because a plaintext receiver
 * advertised as https is an exporter that can never connect.
 */
export const telemetryIngestGrpcUrl = (): string | null => {
  if (!config.INGEST_GRPC_ENABLED) return null
  if (config.TELEMETRY_INGEST_GRPC_URL) return config.TELEMETRY_INGEST_GRPC_URL.replace(/\/$/, '')
  try {
    const host = new URL(config.TELEMETRY_INGEST_URL || config.PUBLIC_URL).hostname
    const scheme = config.INGEST_GRPC_TLS_CERT ? 'https' : 'http'
    return `${scheme}://${host}:${config.INGEST_GRPC_PORT}`
  } catch {
    return null
  }
}

/** Origin the public runtimes (`/x/*`, `/m/*`) are reached on — see RUNTIME_PUBLIC_URL. */
export const runtimePublicUrl = (): string => config.RUNTIME_PUBLIC_URL || config.PUBLIC_URL

/**
 * True while the runtimes answer on the API's own hostname. User-authored mock
 * responses are then sandboxed, because that origin is where the session lives.
 */
export const runtimeSharesApiHost = ((): boolean => {
  try {
    return new URL(runtimePublicUrl()).hostname === new URL(config.PUBLIC_URL).hostname
  } catch {
    return true
  }
})()

/** The web app's origin, no trailing slash — for links a person opens (see WEB_URL). */
export const webUrl = (): string => (config.WEB_URL || config.PORTAL_URL).replace(/\/$/, '')
