# Docker — one command

```bash
docker run -d --name ibrahim-agent --restart unless-stopped \
  --pid host \
  -e IBRAHIM_URL="https://ibrahim.example.com/api/v1" \
  -e IBRAHIM_JOIN_TOKEN="ibrjoin_…" \
  -e IBRAHIM_ENVIRONMENT="production" \
  -p 127.0.0.1:4317:4317 -p 127.0.0.1:4318:4318 \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -v /var/lib/docker/containers:/var/lib/docker/containers:ro \
  -v /proc:/host/proc:ro \
  -v ibrahim-agent-state:/var/lib/ibrahim \
  ghcr.io/ibrahim/agent:latest
```

The image is built from the Go agent repo. It is one binary on `debian:bookworm-slim` —
container logs, journald and OTLP receive are compiled into the agent (DATADOG_IMPLT_2 A3),
so there is no Fluent Bit and no OpenTelemetry Collector inside it:

```bash
docker build -t ghcr.io/ibrahim/agent:latest backend-service/agent-go
```

Mint the token with **+ Add data**. Two kinds, same field:

- `ibrjoin_…` (`POST /infra/nodes`) — single-use, bound to a node row you named. One host.
- `ibrfleet_…` (`POST /infra/fleet-tokens`) — reusable. Use this one if the same `docker run`
  is going onto more than one host or into a launch template: each host arrives as its own
  node named after itself, and a host that loses its state volume reclaims its row rather
  than duplicating it.

## What each flag is for

| Flag | Why |
|---|---|
| `-p 127.0.0.1:4317:4317 -p 127.0.0.1:4318:4318` | OTLP receive (gRPC · HTTP) for apps on this host, published on the **host's** loopback only. On by default for a new enrollment. Inside its own network namespace the agent binds the container's interfaces — its loopback would be reachable by nothing — so these two flags are where the exposure is decided. Drop them if nothing on the host sends OTLP. |
| `docker.sock` (ro) | container discovery + `docker-restart`/`stop`/`start` actions. Read-only: the agent only ever GETs and POSTs to the container endpoints it needs. |
| `/var/lib/docker/containers` (ro) | the json-file driver's logs. The agent's pipeline tails these files rather than the socket — the socket is the agent's, and two readers on it turn a stats poll into a competitor for log delivery. |
| `/proc` → `/host/proc` (ro) | host CPU/memory/network. Without it the agent reports this container's own cgroup as the machine. |
| `ibrahim-agent-state` | the agent token and node keypair (0600), plus the pipeline's tail checkpoints. **Lose this volume and the identity goes with it.** With a single-use join token that means a fresh token and a new node row; with a fleet token the host re-registers and reclaims the row it already had. |

`--pid host` is optional; it makes host process counts real rather than this container's.

The agent enrolls as platform `docker`, which the plane renders as one `docker` log
source tailing every container on the host. Container **names and images** are joined in
from the agent's own heartbeat, because a json-file line carries only the container id.

An application in **another container** reaches the receiver over a shared user-defined
network (`docker network create obs`, `--network obs` on both) at `http://ibrahim-agent:4318`.

## Host journal (optional)

To add a `journald` source on this host, mount the journal read-only — the image carries
`journalctl`, the host provides what it reads:

```bash
  -v /var/log/journal:/var/log/journal:ro \
  -v /run/log/journal:/run/log/journal:ro \
  -v /etc/machine-id:/etc/machine-id:ro \
```

The machine id is how `journalctl` picks this host's journal files out of the directory.

## What it does NOT need

No `--privileged`, no write access to the socket-mounted host paths, no collector binaries
and nothing reachable from off the host: everything is outbound to the plane, and the only
published ports are on `127.0.0.1`.
