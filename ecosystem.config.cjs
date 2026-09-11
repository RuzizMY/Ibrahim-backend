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
      interpreter: NODE,
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
    },
    {
      // PLAN_7 telemetry ingest (Fluent Bit / OTLP) on INGEST_PORT (default 4318).
      // With INGEST_INLINE=1 the API serves ingest itself and this process is optional.
      // Without it, the reverse proxy must send POST /api/v1/telemetry/logs (exact —
      // /api/v1/telemetry/logs/* is the read API) and /api/v1/otlp/* here — see
      // scripts/edge-proxy.mjs. Collectors' OTLP receiver also defaults to 4318, so do
      // not run this on a host whose agent enables OTLP.
      name: "ibrahim-ingest",
      script: "dist/ingest.js",
      interpreter: NODE,
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
    },
  ],
};
