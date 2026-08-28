# Plan 05 — Realtime Hub (SSE / WebSocket)

> Backend.md: §20, §2.1 (realtime-hub)
> Depends on: 01
> Phase: 2

## Goal

Shared realtime infrastructure all engines publish through: SSE channels over Redis pub/sub, `Last-Event-ID` resume, short-lived ticket auth, WebSocket bridge slot (used by plan 16 terminal).

## Design

```ts
realtime.publish(channel, event)         // Redis PUBLISH + ring buffer for resume
GET /api/v1/stream/:channel              // SSE endpoint, channel auth per pattern
POST /api/v1/realtime/ticket             // { channels: [...] } → short-lived signed token
```
Channels (§20): `alerts` (workspace-wide), `workflow-run:{id}`, `pipeline-run:{id}`, `deployment:{id}`, `notifications` (per user), `node-terminal:{sessionId}` (WS, plan 16).

## Tasks

- [x] SSE plugin: proper headers, heartbeat comment every 15s, client-close cleanup.
- [x] Redis pub/sub fan-out: one subscriber connection per node process, in-memory channel→response multiplexing (stateless horizontal scaling, §2.1).
- [x] Event IDs monotonic per channel; resume buffer: Redis Stream per channel (MAXLEN ~1000) — on `Last-Event-ID`, replay from stream before switching live.
- [x] Auth: session cookie or `?token=` ticket (HMAC-signed, 60s TTL, channel-scoped) from `POST /realtime/ticket`; channel authorization: workspace membership for workspace channels, resource ownership check via callback registry (each feature registers `canSubscribe(channel, auth)`).
- [x] Route aliases per spec: `GET /alerts/stream`, `GET /notifications/stream` map to hub channels.
- [x] Notification publisher helper `notifyUser(userId, payload)` (deploy finished, workflow failed — used by later plans).
- [x] Latency budget: publish→client < 1s (§23) — no polling, direct pub/sub push.

## Acceptance criteria

- Two API processes (two ports, same Redis): publish on one, SSE client on other receives < 1s.
- Kill client mid-stream, reconnect with `Last-Event-ID` → missed events replayed in order, no duplicates.
- Ticket auth: expired ticket → 401; ticket for channel A cannot open channel B.
- Viewer of workspace X cannot subscribe to workspace Y's `alerts` channel.
- Heartbeats keep connection alive ≥ 5 min idle.
