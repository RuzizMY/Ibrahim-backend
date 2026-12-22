# ibrahim-service (Node): one image, every Node role. The role is the command:
#
#   node dist/server.js     api (default)          PORT          (3000)
#   node dist/worker.js     worker                 WORKER_HEALTH_PORT (3001, /healthz only)
#   node dist/runtime.js    runtime (/x/*, /m/*)   RUNTIME_PORT  (3004)
#   node dist/ingest.js     ingest (Node port)     INGEST_PORT   (4318) — ibrahim-ingest-go/Dockerfile is the default
#
# Migrations ship as their own target, because drizzle-kit is a devDependency and the
# runtime stage is pruned:
#
#   docker build -t ibrahim-service .
#   docker build --target migrate -t ibrahim-service:migrate .
#
# Config is the process environment (src/config.ts skips .env once DATABASE_URL is set).

ARG NODE_IMAGE=node:22-bookworm-slim

# ---- deps: full node_modules, native addons compiled -----------------------------------
FROM ${NODE_IMAGE} AS deps
# argon2, isolated-vm, duckdb and oracledb ship prebuilds for linux x64/arm64, but
# node-gyp falls back to a source build when one is missing (new Node ABI, other arch)
# and fails without a toolchain — so the toolchain is here, and only here.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# manifests first: this layer re-runs only when dependencies actually change
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# ---- build: tsc to dist/, then drop devDependencies -------------------------------------
FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
# `build` also copies src/modules/telemetry/proto into dist/ (loaded at runtime)
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund

# ---- migrate: drizzle-kit + migrations, nothing else -------------------------------------
# Used by the Helm pre-upgrade hook. Unpruned node_modules: drizzle-kit is a devDependency.
FROM ${NODE_IMAGE} AS migrate
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json drizzle.config.ts ./
COPY --chown=node:node drizzle ./drizzle
USER node
# drizzle.config.ts reads DATABASE_URL (+ DB_SCHEMA) and pins search_path itself
CMD ["node", "node_modules/drizzle-kit/bin.cjs", "migrate"]

# ---- runtime (default target) -------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# tini      PID 1 that reaps: workers spawn python3 and helm, and node does not reap them
# python3   the workflow Python transform sandbox (workflows/sandbox/python.ts) execs it
# helm is NOT here — k8s/helm.ts execs HELM_BIN; mount or extend the image to use it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# production also makes HOST default to 0.0.0.0 (config.ts bindHost).
# --import preloads OTel with its ESM loader hook for every role; it is a no-op until
# OTEL_EXPORTER_OTLP_ENDPOINT is set (src/otel.ts).
ENV NODE_ENV=production \
    PORT=3000 \
    NODE_OPTIONS=--import=/app/dist/otel.js
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json drizzle.config.ts ./
COPY --chown=node:node drizzle ./drizzle
# the base image's `node` user (uid/gid 1000); nothing under /app needs writing —
# temp files (duckdb spill, helm renders) go to os.tmpdir(), an emptyDir in k8s
USER node
EXPOSE 3000
# api only: the other roles listen elsewhere, and k8s ignores HEALTHCHECK (the chart
# probes per role). Override or `--no-healthcheck` when running another role in Docker.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
