// pm2 config. Usage on server:
//   npm ci && npm run build
//   pm2 start ecosystem.config.cjs
//   pm2 save
// Note: .cjs because package.json has "type": "module".
// OTEL: --import preloads src/otel.ts with its ESM loader hook (no-op until
// OTEL_EXPORTER_OTLP_ENDPOINT is set in .env).
const OTEL = "--import ./dist/otel.js";
const NODE = "/home/ubuntu/.nvm/versions/node/v22.23.2/bin/node"; // from `nvm which 22`

// DB connections: every Node process below opens its own postgres-js pool, sized by
// PROCESS_ROLE → DB_POOL_MAX_{API,WORKER,INGEST,RUNTIME} (each falls back to
// DB_POOL_MAX), set in .env. Their sum (plus the Go processes' own pools, a migration
// and a psql session) must fit the pooler's client limit. Behind Supabase's
// transaction pooler (DATABASE_URL on :6543) prepared statements are switched off
// automatically — see docs/MIGRATIONS.md "Connection pooling".
module.exports = {
  apps: [
    {
      name: "ibrahim-api",
      script: "dist/server.js",
      node_args: OTEL,
      interpreter: NODE,
      env: { NODE_ENV: "production", PROCESS_ROLE: "api" },
      max_memory_restart: "1G",
      // SIGTERM → /readyz 503 → 5s drain → close (10s grace) → hard exit at 25s.
      // pm2's default 1.6s would SIGKILL mid-drain.
      kill_timeout: 30000,
    },
    {
      name: "ibrahim-worker",
      script: "dist/worker.js",
      node_args: OTEL,
      // the telemetry role runs in ibrahim-telemetry-worker (Go) below. Remove this line
      // to hand it back — and never run with it unless that process is up, or nothing
      // consumes telemetry-ingest and the queue backs up until ingest sheds (429).
      args: "--exclude telemetry",
      interpreter: NODE,
      // jobs in flight get up to SHUTDOWN_TIMEOUT_MS to finish before the hard exit
      env: { NODE_ENV: "production", PROCESS_ROLE: "worker", SHUTDOWN_TIMEOUT_MS: "55000" },
      max_memory_restart: "1G",
      kill_timeout: 60000,
    },
    // IBRAHIM_RUNTIME Phase 1: the public data plane — deployed endpoints (/x/*) and
    // mock servers (/m/*) on RUNTIME_PORT (default 3004). The API serves both too while
    // RUNTIME_INLINE is on (the default), so this process takes no traffic until the
    // reverse proxy sends /x/* and /m/* here. Only then set RUNTIME_INLINE=0.
    {
      name: "ibrahim-runtime",
      script: "dist/runtime.js",
      node_args: OTEL,
      interpreter: NODE,
      env: { NODE_ENV: "production", PROCESS_ROLE: "runtime" },
      max_memory_restart: "1G",
      kill_timeout: 30000,
    },
    // {
    //   // PLAN_7 telemetry ingest (Fluent Bit / OTLP) on INGEST_PORT (default 4318).
    //   // With INGEST_INLINE=1 the API serves ingest itself and this process is optional.
    //   // Without it, the reverse proxy must send POST /api/v1/telemetry/logs (exact —
    //   // /api/v1/telemetry/logs/* is the read API) and /api/v1/otlp/* here. Collectors' OTLP receiver also defaults to 4318, so do
    //   // not run this on a host whose agent enables OTLP.
    //   name: "ibrahim-ingest",
    //   script: "dist/ingest.js",
    //   interpreter: NODE,
    //   env: { NODE_ENV: "production", PROCESS_ROLE: "ingest" },
    //   max_memory_restart: "1G",
    //   kill_timeout: 30000,
    // },
    // Go port of ibrahim-ingest (ibrahim-ingest-go/, see its README). Same ports, same
    // queue, same pm2 name — run ONE of the two. To switch: build the binary, comment
    // out the Node block above and uncomment this one. cwd must stay this directory:
    // the binary reads ./.env just as the Node process does.
    {
      name: "ibrahim-ingest",
      script: "ibrahim-ingest-go/bin/ibrahim-ingest",
      interpreter: "none",
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
      kill_timeout: 30000,
    },
    // Go port of the worker's telemetry role (the telemetry-ingest consumer + discovery
    // flush; see ibrahim-ingest-go/README.md). The only writer of telemetry to
    // Elasticsearch while ibrahim-worker carries `--exclude telemetry`. Health: :3002/healthz
    {
      name: "ibrahim-telemetry-worker",
      script: "ibrahim-ingest-go/bin/ibrahim-telemetry-worker",
      interpreter: "none",
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
      kill_timeout: 30000,
    },
  ],
};
