// pm2 config. Usage on server:
//   npm ci && npm run build
//   pm2 start ecosystem.config.cjs
//   pm2 save
// Note: .cjs because package.json has "type": "module".
const NODE = "/home/ubuntu/.nvm/versions/node/v22.23.2/bin/node"; // from `nvm which 22`

module.exports = {
  apps: [
    {
      name: "ibrahim-api",
      script: "dist/server.js",
      interpreter: NODE,
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
    },
    {
      name: "ibrahim-worker",
      script: "dist/worker.js",
      // the telemetry role runs in ibrahim-telemetry-worker (Go) below. Remove this line
      // to hand it back — and never run with it unless that process is up, or nothing
      // consumes telemetry-ingest and the queue backs up until ingest sheds (429).
      args: "--exclude telemetry",
      interpreter: NODE,
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
    },
    // IBRAHIM_RUNTIME Phase 1: the public data plane — deployed endpoints (/x/*) and
    // mock servers (/m/*) on RUNTIME_PORT (default 3004). The API serves both too while
    // RUNTIME_INLINE is on (the default), so this process takes no traffic until the
    // reverse proxy sends /x/* and /m/* here. Only then set RUNTIME_INLINE=0.
    {
      name: "ibrahim-runtime",
      script: "dist/runtime.js",
      interpreter: NODE,
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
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
    //   env: { NODE_ENV: "production" },
    //   max_memory_restart: "1G",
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
    },
  ],
};
