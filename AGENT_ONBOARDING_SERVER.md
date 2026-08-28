# Onboarding a Linux server to Ibrahim

How to get `agent/ibrahim-agent.mjs` running on a remote Linux host (AWS EC2 or
anything else) and reporting into the control plane.

## How the traffic flows

```
  AWS server                          control plane
  ┌────────────────┐                  ┌──────────────────┐
  │ ibrahim-agent  │ ──── outbound ──▶│ ibrahim-service  │
  │  (root)        │   HTTPS + WSS    │  :3000           │
  └────────────────┘                  └──────────────────┘
```

**The agent dials out. The plane never dials in.** No inbound security-group rule
is needed on the server. What *is* needed is that the plane's `PUBLIC_URL` is an
address the server can reach — that is the single most common reason onboarding
fails.

---

## Prerequisites

### On the server

| requirement | why |
|---|---|
| **Node 22+** | the persistent WSS transport needs a global `WebSocket`. Node 18/20 start fine but silently fall back to the HTTP poll: commands land in up to `INTERVAL` seconds instead of sub-second, and the browser terminal never works |
| Linux with `/proc` | CPU, memory and network metrics are read from `/proc/stat`, `/proc/meminfo`, `/proc/net/dev` |
| root (or equivalent) | `systemctl`, `reboot`, writes under `/etc` |
| outbound HTTPS/WSS | to the plane. Nothing inbound |

Optional binaries — a missing one fails that action only, the agent keeps running:

| binary | unlocks |
|---|---|
| `df`, `ps` | disk metrics, the `processes` collector (present on every distro) |
| `systemctl` | `service-status`, `restart/stop/start-service`, `services` collector |
| `/var/run/docker.sock` (readable) | container inventory, `docker-restart/stop/start` |
| `docker` CLI | container log streaming |
| `journalctl` | systemd unit log streaming |
| `script` (util-linux) | the browser pty (`terminal-open`) |
| `openssl` | the `ssl` certificate-expiry collector |
| `pm2` | `pm2-restart`, `pm2-stop`, `pm2` collector |

### On the plane

Reachable from the server, and a workspace you are **admin** or **owner** of.

---

## Part 1 — plane side

### 1.1 Make the plane reachable

Pick one. The agent needs a stable address; how you get it is up to you.

**Plane already deployed on a public host** — nothing to do. Set
`IBRAHIM_URL=https://ibrahim.yourdomain.com/api/v1` in Part 2 and skip ahead.

**Plane on a laptop behind NAT** — it is not reachable from AWS as-is: the public
IP belongs to your router, and nothing forwards to the laptop. Tunnel it:

```bash
ngrok http 3000
# → Forwarding  https://490f-175-139-185-29.ngrok-free.app -> http://localhost:3000
```

Tailscale is the better long-lived option (stable `100.x` address, no rotating
URL, no public exposure) if both machines can join a tailnet.

### 1.2 Point `PUBLIC_URL` at that address

In `.env` on the plane:

```bash
PUBLIC_URL=https://490f-175-139-185-29.ngrok-free.app
```

This is not cosmetic. `agentWsUrl()` in `src/modules/infra/agent-ws.ts` builds the
agent's WebSocket URL as `PUBLIC_URL` with `http`→`ws` plus the path `/ws/agent`, and
hands it over **at enrollment**. Leave `PUBLIC_URL` as `http://localhost:3000` and
every agent enrolls holding `ws://localhost:3000/ws/agent`, which resolves to the
server itself and never connects.

Note the socket lives at the root, **not** under `/api/v1` — it is served off the raw
HTTP `upgrade` event, so it bypasses Fastify routing entirely.

Restart the plane so the new value is loaded — `.env` is read once at startup.

```bash
npm run dev:all          # dev
# or: systemctl restart ibrahim-api ibrahim-worker
```

Confirm the restart actually happened *after* the edit:

```bash
curl -s https://490f-175-139-185-29.ngrok-free.app/healthz     # {"ok":true}
```

### 1.3 Get an API token

Tokens are minted from a **session** — an API token cannot mint another one.

```bash
# log in, keep the cookie
curl -s -c /tmp/ibr.jar -X POST http://localhost:3000/api/v1/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"..."}'

# find your workspace id and confirm your role is admin/owner
curl -s -b /tmp/ibr.jar http://localhost:3000/api/v1/auth/me

# mint
curl -s -b /tmp/ibr.jar -X POST http://localhost:3000/api/v1/api-tokens \
  -H "X-Workspace-Id: <workspace-id>" \
  -H 'content-type: application/json' \
  -d '{"name":"agent-provisioning","scopes":["write:infra","read:*"]}'
# → { ..., "token": "ibr_..." }   plaintext, shown exactly once
```

```bash
export ADMIN_TOKEN=ibr_...
export WS_ID=<workspace-id>
export PLANE=https://490f-175-139-185-29.ngrok-free.app
```

`write:infra` is what `POST /infra/nodes` requires. The token's owner must also hold
the **editor** role or above — scope and role are both checked.

### 1.4 Create the node, get a join token

```bash
curl -s -X POST $PLANE/api/v1/infra/nodes \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -H "X-Workspace-Id: $WS_ID" \
  -H 'content-type: application/json' \
  -d '{"name":"aws-web-01","roleTags":["web"]}'
```

```json
{ "id": "019f...", "name": "aws-web-01", "joinToken": "..." }
```

**`X-Workspace-Id` is mandatory on every non-auth route.** Without it you get
`400 workspace_required`, which looks like an auth failure but is not.

The join token is returned once and is single-use — it is exchanged for a long-lived
agent token at enrollment. Lost it before enrolling?
`POST /infra/nodes/:id/rotate-join-token`.

---

## Part 2 — server side

### 2.1 Install Node 22

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v          # must print v22.x or newer
```

Amazon Linux 2023:

```bash
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo dnf install -y nodejs
```

### 2.2 Copy the agent

Single file, zero dependencies — no `npm install` on the server.

```bash
# from your laptop
scp agent/ibrahim-agent.mjs ubuntu@<server-ip>:/tmp/

# on the server
sudo install -d -m 0755 /opt/ibrahim /etc/ibrahim
sudo mv /tmp/ibrahim-agent.mjs /opt/ibrahim/
```

### 2.3 Enroll (once)

```bash
sudo IBRAHIM_URL=$PLANE/api/v1 \
     IBRAHIM_JOIN_TOKEN=<joinToken> \
     IBRAHIM_STATE_FILE=/etc/ibrahim/agent.json \
     node /opt/ibrahim/ibrahim-agent.mjs
```

Success looks like:

```
ibrahim-agent 2.1.0 node=019f... interval=15000ms transport=ws+poll
agent socket ready
```

`transport=ws+poll` plus `agent socket ready` means the WebSocket is up. Plain
`transport=poll` means it is not — see troubleshooting.

Ctrl-C once you see it. The agent generated an Ed25519 keypair, exchanged the join
token for an agent token, and wrote both to `/etc/ibrahim/agent.json` (mode 0600).
The private key never leaves the host. **Do not pass `IBRAHIM_JOIN_TOKEN` again** —
it is spent, and later runs read the state file.

### 2.4 Run it under systemd

`/etc/systemd/system/ibrahim-agent.service`:

```ini
[Unit]
Description=Ibrahim infra agent
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/node /opt/ibrahim/ibrahim-agent.mjs
# absolute prefixes the file-* actions may touch. Empty = every file action refused
Environment=IBRAHIM_ALLOWED_PATHS=/srv/app:/etc/nginx
# root shells — see "Dangerous actions" before enabling either
#Environment=IBRAHIM_ALLOW_SCRIPT=1
#Environment=IBRAHIM_ALLOW_TERMINAL=1
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ibrahim-agent
journalctl -u ibrahim-agent -f
```

---

## Part 3 — verify

From the plane:

```bash
curl -s $PLANE/api/v1/infra/nodes \
  -H "authorization: Bearer $ADMIN_TOKEN" -H "X-Workspace-Id: $WS_ID"
```

Within one interval (15 s default) the node should show `status: "online"` with live
CPU, memory, disk and network figures, plus its container list if Docker is present.

Then exercise a command end to end:

```bash
curl -s -X POST $PLANE/api/v1/infra/nodes/<node-id>/commands \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -H "X-Workspace-Id: $WS_ID" \
  -H 'content-type: application/json' \
  -d '{"action":"service-status","params":{"service":"ssh"}}'
```

On a live socket the result comes back in under a second. On the poll fallback it
takes up to `INTERVAL`.

---

## Environment reference

| variable | default | purpose |
|---|---|---|
| `IBRAHIM_URL` | `http://localhost:3000/api/v1` | plane API base. `https://` is handled; the scheme picks the transport |
| `IBRAHIM_JOIN_TOKEN` | — | one-time enrollment token. First run only |
| `IBRAHIM_STATE_FILE` | `./ibrahim-agent.json` | agent token + private key, written 0600 |
| `IBRAHIM_DOCKER_SOCK` | `/var/run/docker.sock` | Docker Engine socket |
| `IBRAHIM_WS_URL` | from enrollment | override the WS URL (use when a tunnel URL rotates) |
| `IBRAHIM_NO_WS` | — | `1` forces the HTTP poll — for networks that block WebSockets |
| `IBRAHIM_ALLOWED_PATHS` | empty | `:`-separated absolute prefixes the `file-*` actions may touch. Empty refuses all |
| `IBRAHIM_ALLOW_SCRIPT` | off | `1` permits `run-script` |
| `IBRAHIM_ALLOW_TERMINAL` | off | `1` permits the browser pty |
| `IBRAHIM_FILE_MAX_BYTES` | `10000000` | cap on a single `file-read` |
| `IBRAHIM_FETCH_RETRIES` | `5` | resume attempts for `file-fetch` after a network drop |

---

## Dangerous actions

Every command is Ed25519-signed by the plane and verified on the host before it
runs — a stolen agent token alone cannot actuate anything. Two actions carry a
**second, host-local** gate on top of the plane's per-node allowlist, because a
compromised or buggy plane must not be able to hand a root process an arbitrary
shell body or path:

- **`run-script`** needs `IBRAHIM_ALLOW_SCRIPT=1`. This is remote code execution as
  root. Leave it off unless the host genuinely needs it.
- **`terminal-open`** needs `IBRAHIM_ALLOW_TERMINAL=1`. A browser pty is a root shell
  by another name.
- **every `file-*` action** needs its target under `IBRAHIM_ALLOWED_PATHS`. Prefix
  matching is exact on boundaries: `/srv/app` allows `/srv/app` and `/srv/app/...`,
  never `/srv/apples`. Paths containing `..` are refused.

The redundancy is deliberate: refused server-side *and* agent-side.

---

## Troubleshooting

| symptom | cause | fix |
|---|---|---|
| `no agent token on disk and IBRAHIM_JOIN_TOKEN not set` | first run without a join token, or wrong `IBRAHIM_STATE_FILE` | pass `IBRAHIM_JOIN_TOKEN`, or point at the existing state file |
| `push failed: connect ECONNREFUSED` | `IBRAHIM_URL` unreachable from the server | `curl $IBRAHIM_URL/../healthz` from the server. Behind NAT? See 1.1 |
| `transport=poll`, no `agent socket ready` | Node < 22 (no global `WebSocket`), `IBRAHIM_NO_WS=1`, or a `wsUrl` the server can't reach | check `node -v`; check `wsUrl` in the state file — `ws://localhost:...` means `PUBLIC_URL` was wrong at enrollment |
| `400 workspace_required` | missing `X-Workspace-Id` | add the header. Required on every non-auth route |
| `403 Token missing scope write:infra` | token minted without the scope | re-mint with `write:infra` |
| `404 workspace` | the token's owner is not a member of that workspace | existence is deliberately not leaked — check the workspace id |
| `signature verification failed` in the result | plane and agent disagree on the canonical JSON encoding | `canonicalJson()` in the agent must stay byte-identical to `src/modules/infra/protocol.ts`. Change both together |
| `refusing unsigned/invalid command` | the agent could not fetch the plane's public key | check `GET /infra/agent/pubkey` is reachable with the agent token |
| commands sit in `dispatched` then `timeout` | poll fallback plus a short command TTL | get the socket up, or raise `INFRA_COMMAND_TTL_SECONDS` on the plane |
| `run-script disabled on this host` | working as designed | set `IBRAHIM_ALLOW_SCRIPT=1` only if you mean it |
| everything worked, then stopped after an ngrok restart | the tunnel URL rotated | see below |

### When a tunnel URL rotates

ngrok's free tier issues a new hostname on every start. The agent's stored `wsUrl`
is then stale. Fix without re-enrolling — update the unit:

```ini
Environment=IBRAHIM_URL=https://<new>.ngrok-free.app/api/v1
Environment=IBRAHIM_WS_URL=wss://<new>.ngrok-free.app/ws/agent
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart ibrahim-agent
```

Also update `PUBLIC_URL` on the plane and restart it, or the *next* node to enroll
gets the old address. A stable address — Tailscale, a reserved domain, or the plane
deployed on a public host — removes this whole class of problem.

---

## Recommended: put the plane on a real host

Tunnelling to a laptop is fine for a first test. For anything ongoing, deploy the
control plane to a server and point agents at it directly:

```bash
IBRAHIM_URL=https://ibrahim.yourdomain.com/api/v1
```

No tunnel, no rotating hostname, no laptop that has to stay awake. If the plane runs
on the same box you are monitoring, `IBRAHIM_URL=http://127.0.0.1:3000/api/v1` and
the whole network problem disappears.

Whatever fronts the plane must proxy WebSocket upgrades — the agent channel, the
browser terminal and pod exec all hang off the raw HTTP `upgrade` event. Caddy does
this by default; nginx needs `Upgrade` and `Connection` headers set explicitly.


sudo /opt/node22/bin/node /opt/ibrahim/ibrahim-agent.mjs