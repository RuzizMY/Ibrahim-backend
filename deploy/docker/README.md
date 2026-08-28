# Docker — one command

```bash
docker run -d --name ibrahim-agent --restart unless-stopped \
  --pid host \
  -e IBRAHIM_URL="https://ibrahim.example.com/api/v1" \
  -e IBRAHIM_JOIN_TOKEN="ibrjoin_…" \
  -e IBRAHIM_ENVIRONMENT="production" \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -v /var/lib/docker/containers:/var/lib/docker/containers:ro \
  -v /proc:/host/proc:ro \
  -v ibrahim-agent-state:/var/lib/ibrahim \
  ghcr.io/ibrahim/agent:latest
```

Mint the token with **+ Add data**. Two kinds, same field:

- `ibrjoin_…` (`POST /infra/nodes`) — single-use, bound to a node row you named. One host.
- `ibrfleet_…` (`POST /infra/fleet-tokens`) — reusable. Use this one if the same `docker run`
  is going onto more than one host or into a launch template: each host arrives as its own
  node named after itself, and a host that loses its state volume reclaims its row rather
  than duplicating it.

## What each mount is for

| Mount | Why |
|---|---|
| `docker.sock` (ro) | container discovery + `docker-restart`/`stop`/`start` actions. Read-only: the agent only ever GETs and POSTs to the container endpoints it needs. |
| `/var/lib/docker/containers` (ro) | the json-file driver's logs. Fluent Bit tails these files rather than the socket — the socket is the agent's, and two readers on it turn a stats poll into a competitor for log delivery. |
| `/proc` → `/host/proc` (ro) | host CPU/memory/network. Without it the agent reports this container's own cgroup as the machine. |
| `ibrahim-agent-state` | the agent token and node keypair (0600). **Lose this volume and the identity goes with it.** With a single-use join token that means a fresh token and a new node row; with a fleet token the host re-registers and reclaims the row it already had. |

`--pid host` is optional; it makes host process counts real rather than this container's.

The agent enrolls as platform `docker`, which the plane renders as one `docker` log
source tailing every container on the host. Container **names and images** are joined in
from the agent's own heartbeat, because a json-file line carries only the container id.

## What it does NOT need

No `--privileged`, no write access to the socket-mounted host paths, and no inbound
port: everything is outbound to the plane, and the collectors' own endpoints bind
loopback only.
