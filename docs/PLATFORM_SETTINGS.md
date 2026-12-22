# Platform settings in the database

How deployment-wide settings move out of `.env` into Postgres, editable from
`/settings` → Platform, without a redeploy. Written 2026-12-19.

## 1. Why

`src/config.ts` defines ~485 settings. Every one is read from the environment
once, at process start. Changing one means editing `.env` (or a Helm value) on
the server and restarting every process that reads it. For settings operators
tune often — build concurrency, timeouts, where builds run — that is slow and
leaves no record of who changed what.

## 2. The rule: three layers

| Layer | Where | Examples |
|---|---|---|
| **Bootstrap** | env / Kubernetes Secret / secret manager, never the database | `DATABASE_URL`, `REDIS_URL`, `VAULT_MASTER_KEY*`, session/auth secrets, `PORT`, `HOST`, `PUBLIC_URL`, process role flags |
| **Platform settings** | `platform_settings` table, edited in `/settings` → Platform | timeouts, concurrency, limits, retention, build hosts, connections |
| **Env pin** | env | any platform setting that is ALSO set in the environment |

Precedence, per setting: **env pin → database → built-in default**.

- A setting present in the process environment (including one loaded from
  `.env`) is **pinned**. The UI shows it read-only with "set by environment",
  and a write is refused (`409 setting_pinned_by_env`). GitOps/Helm installs
  stay authoritative; removing the variable hands the setting to the UI.
- Bootstrap settings are never offered: the process needs them to reach the
  database the settings live in, and the vault master key in the database it
  encrypts would protect nothing.

## 3. Enterprise requirements (apply to every phase)

1. **Allow-list, typed.** Only settings named in the registry
   (`src/lib/platform-settings/registry.ts`) can be stored. A value is validated
   by the SAME zod field `config.ts` uses for the env variable, so a database
   value means exactly what the env value would; a bad value is refused at save
   and, if one is ever found at load, skipped with a log line — never a crash.
2. **Stored as text, in env form.** `"900000"`, `"true"`, `"buildkit"`. One parser
   for both sources.
3. **Audit + history.** Every change writes an audit row
   (`platform_setting.update` / `.reset`) and a `platform_setting_versions` row
   (old value, new value, who, when). Revert = save an old value again.
4. **Secrets in the vault only.** A secret (an SSH key, a password) is stored
   with `vault.put` under a platform owner; rows and API answers only say "set".
5. **Test before apply** for anything that connects somewhere (build hosts in
   P1; storage, telemetry, registry later).
6. **Live reload.** A change publishes on Redis (`ibrahim:platform-settings`);
   every API and worker process reloads its overlay within a second. A 60 s
   poll is the safety net for a missed message. A setting that cannot apply
   live is marked `restart` and the UI says so.
7. **Who may edit.** A *platform admin*: a signed-in session (never a token)
   whose user is an **owner** of the current workspace, and — when
   `PLATFORM_ADMIN_EMAILS` is set — whose email is in that list. Set the list on
   any deployment shared by unrelated teams; these settings affect every
   workspace.
8. **Break-glass.** `IBRAHIM_IGNORE_DB_SETTINGS=1` boots on env + defaults only,
   and the build-host registry is ignored (builds use `DOCKER_HOST`). The UI
   shows a banner while it is on.
9. **Export / import** (P5) as YAML, so a GitOps repo can hold the same values.

## 4. Inventory — what can move

| Group | Settings | Verdict |
|---|---|---|
| Database connection | `DATABASE_URL`, `DB_POOL_*`, `MIGRATION_DATABASE_URL` | **Never.** Bootstrap. |
| Redis, vault, sessions, OIDC signing, ports, process roles | `REDIS_URL`, `VAULT_*`, `AUTH_*` secrets, `PORT`, `HOST`, `PUBLIC_URL` | **Never.** Bootstrap / security root. |
| Build execution | `PIPELINE_*` timeouts, slots, BuildKit tuning, job resource caps, debug sessions | **P0** — all read at call time, so they apply live. |
| Build hosts | `DOCKER_HOST`, `DOCKER_SSH_KEY_PATH`, `PIPELINE_BUILDKIT_ADDR/NETWORK/CONCURRENCY` per machine | **P1** — a registry of hosts. |
| Tunables | `RETENTION_*`, `TELEMETRY_DEFAULT_*`, `LOADTEST_*`, `RUM_*`, `ASSISTANT_*` limits | **P2** — mostly mechanical; each key checked for module-level capture first. |
| Object storage | `S3_*` endpoint, bucket, keys | **P3** — editing endpoint/keys is safe after Test (one client in `lib/storage.ts`). Changing bucket/provider moves no data → a guided migration, not an edit. |
| Container registry | `REGISTRY_*` | **P3**, same shape as storage. |
| Telemetry store | `ES_*`, `CLICKHOUSE_*` connections; `TELEMETRY_STORE` mode | **P4** — connections editable with Test. The es → dual → clickhouse mode is a data migration with an order; it gets a guided screen, never a dropdown. |
| Integrations | GitHub App, CCC key, SMTP, model provider defaults | **P5** — secrets to the vault. |
| Modules | `ENABLED_MODULES` | **P5** — routes are registered at boot, so `restart`. |
| Process shape | ingest ports, gRPC listener, worker roles | **Keep in env.** They decide how many processes run — deployment, not configuration. |

## 5. Phases

| Phase | Scope | Status |
|---|---|---|
| **P0** | `platform_settings` + `platform_setting_versions`, the loader (precedence, overlay onto `config`, Redis reload, 60 s poll), audit, history, break-glass, `/settings` → Platform → Settings; the pipeline group of §4 plus a new `PIPELINE_WORKER_CONCURRENCY` | **Built** |
| **P1** | `build_hosts` registry + SSH key in the vault, Test, enable/drain, one worker driving N hosts, per-host BuildKit, `/settings` → Platform → Build hosts | **Built** |
| P2 | Tunables (§4) | Not started |
| P3 | Object storage + registry connections, hot-reloadable clients, Test, key rotation | Not started |
| P4 | Telemetry store connections + guided store migration | Not started |
| P5 | Integration credentials, module toggles (restart), YAML export/import | Not started |

## 6. How P0 works

- **Overlay, not a rewrite.** `config` stays the one object every module reads.
  `loadPlatformSettings()` writes database values onto it in place, so the
  ~960 `config.X` reads that happen at call time see the new value with no code
  change. A setting is only added to the registry after checking nothing
  captures it at module load (`const x = config.X` at top level), because a
  captured value would never change — those are `restart` settings.
- **Reset** restores the value the process booted with for that key (the
  default, since a pinned key can never be in the database).
- **Boot order.** API (`server.ts`) and worker (`worker.ts`) await the loader
  right after the database is reachable, before queues and workers start, then
  subscribe for changes. Runtime and ingest processes do not load it: none of
  their settings are in the registry.
- **Worker concurrency.** `PIPELINE_WORKER_CONCURRENCY` (default 5, the old
  hard-coded value) is applied to the `pipeline-jobs` BullMQ worker at start
  and again on every reload (`worker.concurrency = n`).

API (platform admin only):

| Route | |
|---|---|
| `GET /platform/access` | `{ admin, reason }` — any signed-in user; drives whether the section shows |
| `GET /platform/settings` | every registry setting with `value · source (env\|database\|default) · default · apply (live\|restart)`, and `ignoreDb` |
| `PUT /platform/settings/:key` | `{ value }` — validated, refused when pinned |
| `DELETE /platform/settings/:key` | back to the default |
| `GET /platform/settings/:key/history` | the last 50 changes |

## 7. How P1 works

**Model.** `build_hosts`: name, `docker_host` (`ssh://user@host[:port]`,
`tcp://host:2375`, `unix:///var/run/docker.sock`), `enabled`, `draining`,
`max_runs` (pipeline runs at once on this machine), `build_slots` (classic
builder slots), `buildkit_addr` / `buildkit_network` / `buildkit_concurrency`,
`last_check`. The SSH private key and passphrase are vault secrets
(`owner_type = 'build_host'`, the nil workspace); the API only reports
`sshKeySet`.

**Where a run goes.** A run is placed on ONE host for its whole life — job
containers, sidecars, the run's shared workspace volume and the image build
must share a daemon.

1. No enabled hosts in the registry (or break-glass on) → `DOCKER_HOST`
   exactly as before. **Nothing changes for a deployment that never adds a host.**
2. Otherwise the enabled, non-draining hosts are ranked by rendezvous hash of the
   project id (the BuildKit pool's rule), so a project keeps landing on the
   same machine and its local caches stay warm.
3. The run takes a **run slot** on the first host in that order with one free
   (`ibrahim:build-host:<id>:run:<n>`, a renewed Redis lock — a crashed worker's
   slot lapses in 60 s). A host whose Docker does not answer a ping within 5 s
   is skipped for 60 s.
4. All full → the run goes back to the queue with a 5 s delay, still `queued`
   (the per-project concurrency rule's behaviour).
5. The host rides on an `AsyncLocalStorage` for the rest of the run:
   `docker()`, the classic build-slot key, BuildKit's address/network/slots and
   the runner identity on each job all read it. The run log says
   `build host: <name>`.

**Draining** stops new runs; runs already there finish. **Disabling** does the
same and hides the host from placement. Deleting refuses while a run holds a
slot there.

**Capacity.** One worker process now drives every host, so its BullMQ
concurrency (`PIPELINE_WORKER_CONCURRENCY`) should be ≥ the sum of `max_runs`.
Extra worker processes still work and share the same slots.

**Test** (`POST /platform/build-hosts/test` for an unsaved form,
`POST /platform/build-hosts/:id/test` for a saved one) connects with the given
key, reads `docker info` (version, CPUs, memory, OS) and, when a BuildKit
network is named, checks it exists on that host. The result is stored on
`last_check`.

**Not covered by P1** (stay on the API's own `DOCKER_HOST`): "Debug this job"
sessions, workflow `docker` / `container` tasks, load-test and security
runners. They are single-machine features today and say so.

API (platform admin only): `GET/POST /platform/build-hosts`,
`PATCH/DELETE /platform/build-hosts/:id`, the two Test routes.

## 8. Rollout

1. Apply migration `0114_platform_settings`.
2. Deploy API + workers. Nothing changes: no rows, no hosts.
3. In `/settings` → Platform → Build hosts, add the existing build host
   (same `ssh://` address and key as `DOCKER_HOST`), Test, save. Builds now
   place through the registry; with one host that is the same machine.
4. Add the second host. Raise `PIPELINE_WORKER_CONCURRENCY` to the sum of
   `max_runs`.
5. Remove `PIPELINE_*` lines from `.env` for settings you want to manage in
   the UI (a line left in `.env` keeps the setting pinned).
