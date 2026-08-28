# Plan 16 — Infrastructure Management

> Backend.md: §14
> Depends on: 05 (WS/SSE), 10 (deploy targets for K8s views)
> Phase: 5

## Goal

Node inventory + agent metric ingest, container listing, log streaming, audited browser SSH terminal over WebSocket, K8s read views, cost estimates.

## DB (§14.1)

`infra_nodes` per `Node` shape (roleTags, agentVersion, lastSeenAt, status, cloud jsonb).

## Tasks

### 1. Nodes & agent ingest
- [ ] CRUD `/infra/nodes`; enrollment: node created with join token → agent registers with token.
- [ ] Agent ingest endpoint (push, 15s interval): auth by agent token; payload cpu/memory/disk/network + container stats + heartbeat → `ibrahim-metrics-*`; `lastSeenAt` update; status online|offline (heartbeat timeout)|degraded.
- [ ] Lightweight agent binary/script (Node single-file or Go later): collects via /proc + docker socket, pushes JSON. Keep protocol versioned (`agentVersion`).
- [ ] `GET /infra/nodes/:id/metrics?range=&metric=cpu|memory|disk|network` → timeseries (reuse plan-15 query helpers).
- [ ] `GET /infra/nodes/:id/containers` → `[{id, name, image, status, cpuPct, memMb, restarts}]` (latest agent report).
- [ ] `GET /infra/nodes/:id/logs?unit=|container=` — SSE: agent long-polls/streams requested log source upward (command channel to agent), hub relays.

### 2. SSH terminal (§14.1)
- [ ] `POST /infra/nodes/:id/terminal` — **Admin+** → `{wsUrl, sessionToken}` (short-lived).
- [ ] WebSocket bridge `node-terminal:{sessionId}` (plan-05 hub): server-side ssh2 connection (key from vault) ↔ WS; resize/stdin/stdout frames.
- [ ] Audit start/stop mandatory; optional full session recording (input+output → object storage, flag per workspace).

### 3. Kubernetes views
- [ ] `GET /infra/k8s/:targetId/namespaces | /pods?namespace= | /deployments?namespace= | /events?namespace=` — read-only via plan-10 K8s target client.

### 4. Cost
- [ ] `GET /infra/cost?range=` → per-node `hourlyCostUsd × uptime` + total estimate; nodes without cloud info excluded, flagged.

## Acceptance criteria

- Agent on docker fixture registers, pushes metrics; killing agent → node `offline` after timeout.
- Metrics + containers endpoints return live data; logs SSE streams container output.
- Terminal: Editor → 403; Admin gets WS session, commands execute, audit rows for start/stop; recording flag stores transcript.
- K8s views list namespaces/pods from kind fixture.
- Cost sums seeded hourly costs over range correctly.
