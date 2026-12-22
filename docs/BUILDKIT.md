# BuildKit for pipeline image builds

Status: **B0 – B6 built.** B1 is off by default (`PIPELINE_IMAGE_BUILDER=classic`); B2 and B3 follow it (on whenever a build runs on BuildKit); B4 is opt-in per step and needs BuildKit; B5 is on as soon as more than one builder is configured; B6 is opt-in per step (`with.railpack`) and needs BuildKit.

## 1. Why

The `docker-build` step builds every image on one shared Docker daemon with the
**classic builder**, through dockerode. That has three costs:

1. **Builds take turns.** Two classic builds restoring the same cached layer at
   once can corrupt the daemon's containerd image store (the `moby-dangling@…`
   record — see `pipelines/buildlock.ts`). So `PIPELINE_DOCKER_BUILD_SLOTS`
   defaults to 1 and every build on a host queues behind the one before it.
   Real example: Recal Radikal Backoffice Web #16 waited 639 s for the slot.
2. **Weak cache.** The registry cache (`<repo>:buildcache`) only covers the
   final stage of a multi-stage Dockerfile, it has to be pulled whole before the
   build starts, and a lockfile change re-runs the full `npm ci`.
3. **Serial stages.** Independent stages of a multi-stage Dockerfile run one
   after another.

Already shipped to reduce the symptoms: `.dockerignore` honoured while the
context streams (`pipelines/dockerignore.ts`) and generated for template
pipelines; the job's timeout clock paused while it queues
(`pipelines/deadline.ts`); a separate queue limit,
`PIPELINE_DOCKER_SLOT_WAIT_MS`.

## 2. Why BuildKit is not a switch

BuildKit is Docker's newer build engine. It is safe to run in parallel, caches
every stage, runs independent stages concurrently, and can export its cache to
a registry. It is not used today because of how it talks to its client.

A BuildKit build is two connections: `POST /build?version=2&session=<id>` and a
long-lived `POST /session` (gRPC over an upgraded HTTP connection). During the
build BuildKit calls the client back over that session — for registry
credentials when a `FROM` resolves a base image, for context files, for
`--secret` and `--ssh` mounts. dockerode sends `/build` only and never opens a
session, so every `FROM` failed with `no active session … context deadline
exceeded`. This happens on any host; it is the client library, not the machine.

The fix is a client that implements the session: `buildctl` (or `docker
buildx`). Writing the session gRPC server in Node ourselves is possible but
large, with no library to lean on.

How others avoid the shared-daemon problem, for reference: GitHub Actions and
Cloud Build give each job its own VM; GitLab uses Docker-in-Docker per job or a
daemonless builder; Railway, Fly.io and Depot run BuildKit. None of them share
one classic daemon between concurrent builds.

## 3. Target architecture

```
runner (docker-build step)
   │
   ▼
ImageBuilder ──┬─ classic   today's dockerode path; fallback only once B1 ships
               ├─ buildkit  buildctl in a helper container → buildkitd service
               └─ remote    later: a pool of buildkitd, or a hosted builder
```

- **`buildkitd`** — a long-running service, one per build host to start with
  (`moby/buildkit`, pinned). Independent of the Docker daemon, safe to run
  builds in parallel, with its own garbage collection (`keepBytes`). The build
  lock stays, but with N slots (`PIPELINE_BUILDKIT_CONCURRENCY`) instead of 1.
- **Helper container** per build, from the same pinned image (it ships
  `buildctl`):
  - the runner copies the filtered build context in with `putArchive` (the
    `.dockerignore` filter applies exactly as today);
  - registry credentials are written as a `config.json` file inside it — never
    an environment variable, never logged;
  - it runs:
    ```
    buildctl --addr tcp://buildkitd:1234 build \
      --frontend dockerfile.v0 --local context=/ctx --local dockerfile=/ctx \
      --import-cache type=registry,ref=<repo>:buildcache \
      --export-cache type=registry,ref=<repo>:buildcache,mode=max   # not for PR builds
      --output <per phase> --metadata-file /out/meta.json --progress plain
    ```
  - `buildctl` opens the session itself, which is what dockerode could not do;
  - `meta.json` carries the image digest for the release row and signing.

## 4. Phases

| Phase | Change | Effect | Size |
|---|---|---|---|
| **B0** ✅ | The `docker-build` step goes through an `ImageBuilder` interface; today's code becomes the `classic` driver | None — refactor only | ~1 day |
| **B1** ✅ | `buildkit` driver + the buildkitd service. Output loaded into the Docker daemon (`type=docker`), so `docker-push`, `scan` and signing are unchanged. `PIPELINE_IMAGE_BUILDER=classic\|buildkit` plus a per-project override; more slots when on BuildKit | Queueing mostly gone; every stage cached | 3–4 days |
| **B2** ✅ | Registry cache in BuildKit's format (`mode=max`) — shipped with B1. Generated Dockerfiles gain package-cache mounts on their install line — only when the driver is BuildKit, because the classic builder rejects `--mount`. Only the Python generator installs inside the image, so that is where the mounts go (§9) | A lockfile change stops costing a full install | 2 days |
| **B3** ✅ | Push straight from BuildKit's output; no load into the daemon. Build to a tar on the worker → scan the tar → push it with `crane` → digest from the registry → sign. Scan-before-push is kept (§10) | Saves the load step; frees the daemon | 3 days |
| **B4** ✅ | Build secrets (`--secret`, e.g. a private npm token), ssh mounts for private git dependencies, multi-platform (amd64 + arm64) (§11) | New use cases | 2–3 days |
| **B5** ✅ | Scale out: a pool of buildkitd (Kubernetes StatefulSet), a project routed to the same builder so its cache stays warm, autoscaling, metrics (§12) | Many workers and hosts | ~1 week |
| **B6** ✅ | Builds with no Dockerfile through Railpack, itself a BuildKit frontend (§13) | Replaces generated Dockerfiles for common stacks | ~1 week |

First rollout: B0 + B1 for two applications (Recal Radikal Backoffice Web, AIMD
FRONTEND), compare build times, then make BuildKit the default.

## 5. Use cases covered

- **Many concurrent builds** — buildkitd runs them in parallel; B5 scales out.
- **Monorepos, multi-stage Dockerfiles** — stages in parallel, all stages cached.
- **Private dependencies** — secret and ssh mounts that never land in a layer (B4).
- **ARM hosts** — multi-platform images (B4).
- **A repository's own Dockerfile** — read unchanged; BuildKit takes ordinary Dockerfiles.
- **No Dockerfile** — generated by the app templates, or planned by Railpack (B6, `with.railpack`).
- **An image tag with no registry** (`web:abc`) — builds on BuildKit too, with
  buildkitd's local cache only; there is nowhere to export a registry cache.

## 6. Rules from day one

1. **Tenant separation.** A shared buildkitd shares cache-mount directories
   across projects: a mount's default id is its target path, so every project's
   `/root/.npm` would be one directory, readable by any workspace that builds
   there. Generated Dockerfiles always set `id=<projectId>-<tool>`. A
   repository's own Dockerfile cannot be rewritten, so B5 gives each workspace
   (or each trust level) its own buildkitd.
2. **Pull requests read the cache and never write it** — `--export-cache` is
   omitted, as the classic path already does. A PR must not plant layers a
   release build then starts from.
3. **How buildkitd runs** — the rootless image needs relaxed seccomp/apparmor;
   the rootful one needs `--privileged`. Each deployment picks one and the
   deploy docs say which.
4. **Fallback, never failure.** buildkitd unreachable → build with `classic`
   and log why. A build does not fail because the new builder is down.
5. **Measure.** Per-step cache hits, queue wait, build p50/p95, recorded so CI
   insights can show the change. Those numbers decide when `classic` retires.

## 7. What B0 built

`src/modules/pipelines/imagebuild/`:

- `types.ts` — `ImageBuilder`, `ImageBuildRequest`, `ImageBuildIO`,
  `ImageBuildResult`. A driver receives the job container, the context folder,
  the tag, the Dockerfile name, the cache reference, whether it may write the
  cache and the registry credentials; it reports `built` (with the cache
  reference `docker-push` should publish, if any) or `failed`.
- `context.ts` — `openBuildContext()`: reads the context folder out of the job
  container as a tar, applies `.dockerignore`, and counts what was left out.
  Every driver uses it, so filtering cannot drift between them.
- `classic.ts` — the dockerode classic builder exactly as before: the build
  slot, the cache pull, the context meter and stall watchdog, the job-clock
  check, the retry without cache after a corrupt-layer refusal, and tagging the
  cache.
- `index.ts` — `selectImageBuilder()`; `classic` only in B0 (B1 below adds the choice).

`runner.ts` keeps the step's input checks (tag, `with.context`) and the run
bookkeeping (`ctx.images.ref`, `ctx.layerCache.ref`); everything about how an
image is built lives behind the interface.

## 8. What B1 built

`src/modules/pipelines/imagebuild/buildkit.ts` — the `buildkit` driver.

**Choosing it.** `PIPELINE_IMAGE_BUILDER=classic|buildkit` (default `classic`)
for the deployment; a `docker-build` step's `with.builder: buildkit` (or
`classic`) overrides it for one pipeline — no schema change, `with` is free-form.
An unknown value is ignored. The build log says which one ran and why:
`image builder: buildkit (from with.builder)`.

**One build:**

1. The build waits for one of `PIPELINE_BUILDKIT_CONCURRENCY` slots (default 4)
   on that buildkitd — the same Redis slot lock as classic, keyed by the
   buildkitd address, so it never shares slots with the classic builder. The
   job clock is paused while it waits; the wait is capped by
   `PIPELINE_DOCKER_SLOT_WAIT_MS`.
2. A helper container from `PIPELINE_BUILDKIT_IMAGE` (`moby/buildkit:v0.18.2`,
   which ships `buildctl`) is created on the Docker host, on
   `PIPELINE_BUILDKIT_NETWORK` when set. Before it starts, the runner copies in
   `/ibrahim/auth/config.json` (the registry login, mode 0600; `DOCKER_CONFIG`
   points at it), TLS files if configured, and the build context with
   `.dockerignore` applied by `imagebuild/context.ts`.
3. The helper runs `buildctl debug workers`; if buildkitd does not answer it
   prints the reason and exits 75, and the build goes to the classic builder.
   Otherwise it runs `buildctl build` with `--output type=docker`, so the image
   tarball arrives on stdout.
4. The runner demultiplexes the helper's output itself (`demuxFrames`), with
   backpressure — docker-modem's demuxer has none, and an image can be gigabytes.
   stderr is BuildKit's plain progress and goes to the build log; stdout streams
   into `docker load` on the Docker host, so `docker-push`, `scan` and signing
   find the image exactly where the classic builder left it.
5. Cancel or job timeout kills the helper. The helper is always removed.

**Cache.** BuildKit reads `<repo>:buildcache-buildkit` and, outside pull
requests, writes it with `mode=max` during the build. It is a separate tag from
the classic `:buildcache` because the formats differ; sharing one would make
each builder overwrite the other's cache whenever a pipeline switches. Because
the cache is exported during the build, it reaches the registry before the
image is scanned or pushed — unlike classic, where `docker-push` publishes it
after the image.

**Fallback to classic**, with a log line saying why: `PIPELINE_BUILDKIT_ADDR`
empty; TLS files unreadable; buildkitd not answering.

**Settings** (`src/config.ts`): `PIPELINE_IMAGE_BUILDER`,
`PIPELINE_BUILDKIT_ADDR`, `PIPELINE_BUILDKIT_IMAGE`, `PIPELINE_BUILDKIT_NETWORK`,
`PIPELINE_BUILDKIT_CONCURRENCY`, `PIPELINE_BUILDKIT_TLS_DIR` (a folder holding
`ca.pem`, `cert.pem`, `key.pem`; empty = plain TCP).

### Running buildkitd

The helper runs on the Docker host `DOCKER_HOST` names, so buildkitd must be
reachable **from that host**. The simplest setup puts buildkitd on the build
host itself, on a private Docker network:

```
docker network create ibrahim-build
docker volume create buildkitdata
docker run -d --name buildkitd --restart unless-stopped --privileged \
  --network ibrahim-build \
  -v buildkitdata:/var/lib/buildkit \
  -v /etc/ibrahim/buildkitd.toml:/etc/buildkit/buildkitd.toml:ro \
  moby/buildkit:v0.18.2 --addr tcp://0.0.0.0:1234 --config /etc/buildkit/buildkitd.toml
```

then, on the pipeline worker:

```
PIPELINE_BUILDKIT_ADDR=tcp://buildkitd:1234
PIPELINE_BUILDKIT_NETWORK=ibrahim-build
```

No port is published: plain TCP to buildkitd lets whoever reaches it run builds
as root on that host. To reach buildkitd across machines, use mutual TLS
(`--tlscacert/--tlscert/--tlskey` on buildkitd, `PIPELINE_BUILDKIT_TLS_DIR` on
the worker). `deploy/buildkit/buildkitd.toml` is the starting config (4 parallel
steps, cache garbage-collected past ~20 GB). For local development:
`docker compose --profile buildkit up -d buildkitd`.

A registry served over plain HTTP needs a `[registry."host:port"] http = true`
block in `buildkitd.toml`, or the cache import/export fails (the build itself
still succeeds without cache).

### Verified

- Unit tests: `test/pipelines-buildkit.test.ts` (choice, `buildctl` arguments,
  pull-request cache rule, registry login, frame demux at one-byte chunks, the
  helper script run under a real `sh` with a fake `buildctl` — exit 75 on an
  unreachable buildkitd, arguments with spaces and `$(…)` passed through
  untouched — and the fallback when no address is set).
- End to end on a local Docker (OrbStack, Docker 29.8): a real job container,
  buildkitd from the compose profile: first build 7.1 s, rebuild 1.0 s with
  every step `CACHED`, the loaded image runs, `.dockerignore` honoured; a wrong
  address falls back to classic and the build succeeds.

### Not verified yet

- Registry cache export/import and a registry login, against a real registry.
- Behaviour on the production build host, at real image sizes.
- Concurrent `docker load`s into a containerd image store. The race B0's lock
  guards against was in the classic builder restoring cached layers; loads are
  a different code path, but nobody has run several at once on that host.
  Watch for `failed to restore cached image … already exists` after switching.
  B3 removes the load.

### Rollout

1. Run buildkitd on the build host (above) and set the two worker variables;
   leave `PIPELINE_IMAGE_BUILDER=classic`.
2. Set `with.builder: buildkit` on the `docker-build` step of Recal Radikal
   Backoffice Web and AIMD FRONTEND. Compare queue wait and build time, and
   check the second build shows `CACHED` steps.
3. If clean for a few days, `PIPELINE_IMAGE_BUILDER=buildkit` for everyone.

## 9. What B2 built

`src/modules/pipelines/imagebuild/cachemounts.ts` + a few lines in `buildkit.ts`.

**What the plan got wrong.** The table above expected `npm ci` and `go mod
download` inside generated Dockerfiles. There are none: Node, Go and Java
install and build in the job container (cached there by the job-level
dependency cache, docs/CI_GAPS.md G1) and the generated Dockerfile copies the
built workspace. The only generated Dockerfile that installs anything is
Python's (`RUN <install command>`), so B2 is a mount on that line. The registry
cache in `mode=max` was already done in B1.

**Rewritten at build time, not at generation.** The generated Dockerfile is
written by the image step before `docker-build`, and the builder is chosen at
`docker-build` — with a fall back to classic, which rejects `--mount`. So the
stored Dockerfile stays plain. The BuildKit driver reads it out of the job
container, rewrites its own copy, and hands it to the helper in a separate
folder (`--local dockerfile=/ibrahim/df`). The context and the job's copy are
untouched, so a fall back to classic builds the plain file. No stored pipeline
changes, and pipelines generated before B2 get the mounts too.

**Which Dockerfiles.** Only one carrying the exact `ENV PYTHONUNBUFFERED=1
PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1` line the Python generator
writes, under a `FROM python:…` (the test pins the constant to the generator,
since pipelines never imports applications). A repository's own Dockerfile is
never rewritten. Only shell-form `RUN` lines after that `ENV`, and none that
already has a `--mount`.

**The mounts.** One per tool, each a download/wheel cache only:
`/root/.cache/pip`, `/root/.cache/uv`, `/root/.cache/pypoetry/cache`,
`/root/.cache/pypoetry/artifacts`, `/root/.cache/pipenv`. Not `/root/.cache`
as a whole: Poetry's default virtualenv folder is `~/.cache/pypoetry/virtualenvs`,
and a virtualenv inside a mount is not in the image — the build would pass and
the app would crash on its first import. Unused mounts cost nothing. Ids are
`<projectId>-<tool>` (§6 rule 1); a scope that is not a plain id gives no
mounts. The install runs as `unset PIP_NO_CACHE_DIR && export UV_LINK_MODE=copy
&& <command>`: pip treats any value of `PIP_NO_CACHE_DIR` (even `0`) as "off",
and uv's default hard links fail across the mount's filesystem. The image's own
`ENV` is unchanged.

**Pull requests get no mounts** (`cacheScope: null`). A mount is written by
whatever the build runs — a PR's `setup.py` included — and BuildKit has no
read-only mount pip and uv both tolerate. This is §6 rule 2 applied to mounts.

**Settings:** `PIPELINE_BUILDKIT_CACHE_MOUNTS` (default on) — off builds the
generated Dockerfile exactly as written.

**Not done, on purpose:** the Node native-runtime guard's `apt-get install`
(Prisma only). An apt cache mount needs the base image's `docker-clean` hook
removed and the `rm -rf /var/lib/apt/lists/*` dropped — a larger rewrite of a
line that runs for few applications.

### Verified

- Unit tests in `test/pipelines-buildkit.test.ts`: the fingerprint matches
  `generateDockerfile('python', …)`, only the install line changes, no mount
  covers a virtualenv folder, Node/Java/hand-written Dockerfiles are left
  alone, exec form and existing mounts are skipped, a hostile scope gives no
  mounts, the rewritten command run under a real `sh` unsets
  `PIP_NO_CACHE_DIR`, and `buildctl` reads the rewritten file from its folder.
- End to end on a local Docker (OrbStack, Docker 29.8, `moby/buildkit:v0.18.2`):
  a generated Python Dockerfile built, then rebuilt after a `requirements.txt`
  change — the second build re-ran the install and pip answered every
  unchanged wheel with `Using cached`; the image ran, held no `/root/.cache`,
  and kept `PIP_NO_CACHE_DIR=1`. Also through `buildkitBuilder.build` itself,
  from a real job container: the log line `cache mounts: … (5 mounts, ids
  proj-e2e-*)`, every wheel from the cache, image loaded and running.

### Not verified yet

- uv, Poetry and Pipenv installs against their mounts (pip only so far).
- A real pipeline run on the production build host.

## 10. What B3 built

`imagebuild/archive.ts` · `imagebuild/push.ts`, and the archive path through
`buildkit.ts`, `scan.ts` and the `docker-push` step in `runner.ts`.

**One build, one set of bytes.** When the tag names a registry, the BuildKit
driver writes `buildctl`'s `type=docker` tarball to a temp file on the worker
instead of streaming it into `docker load`. The daemon never holds the image.
That tarball is both a `docker save` archive and an OCI image layout
(`index.json` + `blobs/`):

1. **scan** hands trivy the file as it is (no `docker save` export);
2. **docker-push** extracts it in a helper container and runs `crane push
   <layout> <tag>`, which uploads the blobs and BuildKit's manifest unchanged;
3. the **digest** is the one crane reports from the registry (`--image-refs`),
   and that is what the release row records and cosign signs.

So the image that was scanned is the image that was pushed and signed, byte for
byte. A `docker push` re-serializes the manifest; crane over an OCI layout does
not. The plan said "digest from `--metadata-file`"; the registry's answer is
used instead because it is the digest that can actually be pulled.

**Why `crane`, in a container.** It is the push half of a registry client with
nothing else attached, and running it in a short-lived helper on the Docker
host keeps the network the daemon's push had: the helper runs on the **host
network** (`PIPELINE_PUSH_NETWORK=host`), so `localhost:5000` still means the
build host. A registry the daemon reaches over plain HTTP
(`insecure-registries`, read from `docker info`) gets `--insecure`; ggcr already
uses HTTP for `localhost`. The registry login goes in as a `config.json` file,
the B1 rule. Image: `PIPELINE_PUSH_IMAGE`
(`gcr.io/go-containerregistry/crane/debug:v0.22.1` — the debug variant, for its
shell and `tar`).

**When the daemon is still used:**
- a tag with no registry (`web:abc`) or a Docker Hub name (`acme/web`) — loaded
  as in B1; nowhere, or no explicit host, to push to directly;
- the classic builder, including any B1 fallback to it;
- the **pusher cannot run** (its image cannot be pulled, the container cannot be
  created): the archive is loaded into the daemon and pushed from there, with a
  log line. A slower push, never a failed one (§6 rule 4). A registry that
  refuses the push still fails the step, as before;
- `PIPELINE_BUILDKIT_PUSH_DIRECT=false` — B1's behaviour.

**Housekeeping.** Archives live for the run (`RunImageArchives`, removed in the
run's `finally`). A rebuild of the same tag replaces and deletes the earlier
file; a rebuild that went into the daemon instead deletes the stale archive, so
a push never sends an older build. The worker needs disk for one tarball per
image the run builds (plus the scanner's copy inside its own container).

**What changes for pipelines.** An image built on BuildKit with a registry tag
is no longer in the Docker host's image store after `docker-build`. Anything
that ran it from the daemon *before* `docker-push` (a job `services:` entry or
`runsOn` naming the tag the same run just built) would now pull it, and fail
until it is pushed. None of the generated templates do this.

**Settings:** `PIPELINE_BUILDKIT_PUSH_DIRECT` (default on),
`PIPELINE_PUSH_IMAGE`, `PIPELINE_PUSH_NETWORK` (default `host`).

### Verified

- Unit tests in `test/pipelines-buildkit.test.ts`: which tags become archives,
  crane arguments (`--insecure` only when asked, the reference never in shell
  text), digest parsing from the refs file, and archive replace/drop/cleanup.
- End to end on a local Docker (OrbStack, Docker 29.8): buildkitd +
  `registry:2` with htpasswd auth. `buildkitBuilder.build` from a real job
  container kept a 45.8 MB archive, the image was **not** in the daemon,
  `runScan` scanned the archive (trivy 0.58.1, findings reported), and
  `pushArchive` pushed with the login and returned the digest. The pushed image
  pulled and ran. A second image's `index.json` manifest digest equalled the
  registry's digest after the push (byte-preserved). With a pusher image that
  cannot be pulled, `pushArchive` threw `PusherUnavailableError` and
  `loadArchive` loaded the tarball into the daemon.

### Not verified yet

- The whole `docker-push` step inside a real pipeline run (the pieces were run
  directly), and cosign signing of a digest pushed this way.
- Registries with token auth (GHCR, Docker Hub-style realms, ECR) — crane
  handles them, but only htpasswd basic auth was run here.
- The production build host, and real image sizes on the worker's disk.

## 11. What B4 built

`imagebuild/features.ts`, plus `buildkit.ts`, `classic.ts`, `scan.ts` and the
`docker-build` step. No schema change: `with` is free-form, as for
`with.builder`.

```yaml
- uses: docker-build
  with:
    tags: registry.example.com/team/web:${{ commit.sha }}
    builder: buildkit
    secrets: [NPM_TOKEN, { id: npmrc, from: NPMRC_FILE }]
    ssh: GIT_SSH_KEY          # or true (= GIT_SSH_KEY) or { id: github, from: GIT_SSH_KEY }
    platforms: [linux/amd64, linux/arm64]
```

**Build secrets.** Each entry names a **pipeline secret**; a value never appears
in the definition. A bare name is both the id and the secret
(`NPM_TOKEN` → `--mount=type=secret,id=NPM_TOKEN`); `{ id, from }` renames it.
The value is copied into the helper as a file (`/ibrahim/secrets/<id>`, 0600)
and passed as `--secret id=<id>,src=<file>`, never on a command line, in an
environment variable, as a build argument or into a layer. BuildKit mounts it at
`/run/secrets/<id>` for the one `RUN` that asks:

```dockerfile
RUN --mount=type=secret,id=NPM_TOKEN,required=true \
    NPM_TOKEN=$(cat /run/secrets/NPM_TOKEN) npm ci
```

Use `required=true`: without it, a mount whose id does not match any secret is
silently empty and the failure shows up later as an auth error.

**ssh.** The key is a pipeline secret holding a private key (checked for a
`-----BEGIN … PRIVATE KEY-----` line; a missing final newline is added).
`buildctl --ssh default=<key file>` gives BuildKit an agent holding it, so
`RUN --mount=type=ssh git clone git@github.com:…` works and the key never
touches a layer. Known hosts are the Dockerfile's to set
(`ssh-keyscan github.com >> ~/.ssh/known_hosts`); we do not turn host checking
off for it.

**Platforms.** `--opt platform=linux/amd64,linux/arm64`. `moby/buildkit` ships
QEMU emulators, so a build for a platform the host is not runs emulated (slow
for compiled code; native builders per platform are B5's to add). With **one**
platform the output is a docker archive as before (it can be loaded). With
**several** it is an image index, which only an OCI archive can carry, so:
- the tag must name a registry and `PIPELINE_BUILDKIT_PUSH_DIRECT` must be on —
  otherwise the build is refused by name (the daemon cannot hold an index);
- **scan** unpacks the archive to a layout (trivy reads OCI only as a folder)
  and scans **each platform** on its own. The step's counts are the worst
  platform's per severity, so a high finding on any platform trips a `high`
  gate. Findings are the union, one per CVE + package + version. The build log
  has one line per platform;
- **push** sends the index with crane, and the digest recorded and signed is the
  index's. There is no daemon fallback for an index: an unavailable pusher fails
  the step and names the reason.

**Never a quiet fallback.** §6 rule 4 (fall back to classic) is about speed. A
build asking for secrets, ssh or platforms would come out as a different image
on classic, or fail on `--mount` with an unhelpful error. So wherever the driver
would fall back (no `PIPELINE_BUILDKIT_ADDR`, unreadable TLS files, buildkitd
not answering) it **fails** and says what needed BuildKit, and the classic
driver refuses such a request outright (for `with.builder: classic`).

**Refused before any builder runs:** a secret or key whose pipeline secret is
not set (named); an id or secret name that could become a second flag; a
platform that is not `os/arch[/variant]`; more than 20 secrets or 6 platforms;
and secrets or ssh on a **pull request that may come from a fork** (the
placement rule, G10): the Dockerfile is the fork author's, and a secret mount
hands the value to whatever it runs. Platforms alone are fine on a fork.

Secret values are pipeline secrets, so the run log's masker already hides them
if a Dockerfile echoes one.

### Verified

- Unit tests (`test/pipelines-buildkit.test.ts`, 13 new): parsing, flag-injection
  refusals, missing secrets named, fork refusal, `buildctl` arguments (files only,
  OCI for several platforms), classic refusal, no fallback when BuildKit is
  unavailable, and the multi-platform scan merge.
- End to end on a local Docker (OrbStack on arm64, `moby/buildkit:v0.18.2`,
  `registry:2`): one build with a secret, an ssh key and `linux/amd64,linux/arm64`
  through `buildkitBuilder.build`. The secret mount matched its value on both
  platforms, `ssh-add -l` saw the key, and the archive was kept for push.
  `runScan` unpacked it and scanned each platform (`linux/amd64: 2 high`,
  `linux/arm64: 2 high`). `pushArchive` pushed an
  `application/vnd.oci.image.index.v1+json` with both platforms. Each one pulled
  and ran (`x86_64` emulated, `aarch64`), and `/run/secrets` was absent in the
  image.

### Not verified yet

- A full pipeline run with these keys, and cosign signing an index digest.
- `git clone` over the ssh mount against a real private repository (the agent
  was checked with `ssh-add -l`).
- Native (non-emulated) builders per platform; emulated compiled builds are slow.

## 12. What B5 built

`imagebuild/pool.ts` · `imagebuild/stats.ts` · `ci-insights/image-builds.ts`,
the pool loop in `buildkit.ts`, `GET /ci/image-builds`, and
`deploy/buildkit/k8s/buildkitd.yaml`.

### The pool

`PIPELINE_BUILDKIT_POOL` (empty = `PIPELINE_BUILDKIT_ADDR` alone, so B1 setups
are unchanged), one of:

| Form | Example |
|---|---|
| addresses | `tcp://bk-a:1234,tcp://bk-b:1234` |
| discovery | `srv+tcp://_buildkit._tcp.buildkitd.ci.svc.cluster.local` |
| JSON | `[{"addr":"tcp://10.0.0.5:1234","name":"acme","concurrency":8,"workspaces":["<workspace id>"]}]` |

Discovery reads the SRV records of a Kubernetes **headless** Service in front of
a StatefulSet. Their targets are the pods' stable names (`buildkitd-0…`), so a
restarted pod keeps its projects. The records are re-read every
`PIPELINE_BUILDKIT_DISCOVERY_MS` (30 s), which is how the pool follows
autoscaling; a failed lookup keeps the last answer. The same TLS client files
(`PIPELINE_BUILDKIT_TLS_DIR`) are used for every builder, so one CA signs them
all (a wildcard SAN covers the pod names).

### Where a build goes

1. **Tenancy (§6 rule 1).** A workspace named in any builder's `workspaces`
   builds only on those builders, and no other workspace builds there. Every
   other workspace uses the builders with no `workspaces`. This is what makes
   a repository's own cache mounts (which our id prefix cannot reach)
   private: give a workspace — or a trust level — its own builders.
2. **Affinity.** Rendezvous hashing on the project id: each builder gets a score
   from `sha256(project, builder name)`, and the highest one is the project's
   usual builder. The same project lands on the same builder, so its local
   cache is warm. Adding a builder moves only the projects that now score it
   highest (about 1/N of them), and removing one moves only its own projects.
3. **Busy.** For the first `PIPELINE_BUILDKIT_SPILL_AFTER_MS` (30 s) a build
   waits for its usual builder: a short queue costs less than a cold cache.
   After that it takes a free slot on any builder in rank order, and the log
   says it spilled. A spilled build still imports the registry cache (B1), so
   only buildkitd's local cache is missing. The wait is still capped by
   `PIPELINE_DOCKER_SLOT_WAIT_MS`. Slots stay per builder:
   `concurrency` in JSON, otherwise `PIPELINE_BUILDKIT_CONCURRENCY`.
4. **Down.** A builder that does not answer is skipped. The build goes to the
   next one in rank, and that builder ranks last for `PIPELINE_BUILDKIT_DOWN_MS`
   (60 s, per worker process). Only when no builder answers does the build fall
   back to classic, and a B4 build fails instead (§11).

### Numbers (§6 rule 5)

Every `docker-build` step records `imageBuild` on its step in
`pipeline_runs.jobs`:
- `builder` (the one that actually built — `classic` after a fall back) and `name`;
- `queueMs`, and `buildMs` (the step less the queue);
- `steps` and `cached`;
- `spilled`, and the `fallback` reason.

Cache hits are counted over **RUN, COPY and ADD only**, on both builders (BuildKit
`#n CACHED`, classic `---> Using cache`), so the two ratios mean the same thing.
A step from before B5 has no record and is left out, never counted as zero.

`GET /ci/image-builds?from&to[&projectId&branch]` (`read:pipelines`, the CI
health window rules) returns:
- `byBuilder` (classic vs buildkit) and `byName` (each pool member), each with
  builds, failed, build p50/p95 (successful builds only), queue p50/p95, the
  cache-hit ratio and spills;
- `fallbacks`: the reasons, most common first;
- `previous`: the window before, by builder.

These are the numbers that decide when `classic` retires. No screen draws them
yet.

### Kubernetes

`deploy/buildkit/k8s/buildkitd.yaml`:
- a headless Service with a port named `buildkit` (hence `_buildkit._tcp`);
- a StatefulSet (rootful, mTLS, a 100 Gi cache volume per pod, readiness via
  `buildctl debug workers`, 10 min termination grace so running builds finish);
- an HPA on CPU, 2 → 8 pods.

Scale-up is quick. Scale-down is slow on purpose (30 min stabilization, one pod
per 15 min): removing a pod moves its projects to their next-ranked builder,
which starts from the registry cache. The pod's volume is kept (the StatefulSet
default), so scaling back up brings its cache back. The build helper connects
to the pod names, so the Docker host that runs it must resolve cluster DNS.

### Verified

- Unit tests (`test/pipelines-buildkit-pool.test.ts`, 14):
  - parsing all three forms and the refusals;
  - SRV discovery, which keeps its last answer through a DNS failure;
  - tenancy;
  - affinity is stable, spreads across builders, and on adding a fourth builder
    moves projects only to it (about a quarter);
  - down-ranking and its expiry;
  - spill only after the wait;
  - cache counting for both builders;
  - the CI report.
- End to end on a local Docker with two real buildkitd and one dead address:
  - A project whose usual builder was the dead one: the build logged
    `b5dead could not be reached — trying the next builder` and built on `b5b`.
    The rebuild went straight to `b5b` with `steps: 3, cached: 3` (1.2 s against
    5.6 s).
  - With `concurrency: 1` and a 2 s spill time, two simultaneous builds of one
    project: the first took `b5a`, the second waited 2 s, logged the spill and
    built on `b5b` (`spilled: true, queueMs: 2007`).

### Not verified yet

- The manifest on a real cluster: SRV discovery against cluster DNS, the HPA,
  and mTLS with a wildcard certificate.
- A frontend screen for `/ci/image-builds`.
- Queue-depth autoscaling: the HPA scales on CPU only. A builder pool that is
  saturated on slots but not on CPU would need a custom metric.

## 13. What B6 built

`imagebuild/railpack.ts`, plus `buildkit.ts`, `features.ts`, `classic.ts`, the
`docker-build` step and two settings. No schema change: `with` is free-form, as
for B4.

```yaml
- uses: docker-build
  with:
    tags: registry.example.com/team/web:${{ commit.sha }}
    builder: buildkit
    railpack: true                       # detect everything
    # or:
    # railpack:
    #   buildCmd: npm run build          # overrides what Railpack detects
    #   startCmd: node dist/main.js
    #   configFile: deploy/railpack.json # default railpack.json
    secrets: [NPM_TOKEN]                 # optional, as B4
```

**Two steps, one image.** `PIPELINE_RAILPACK_FRONTEND`
(`ghcr.io/railwayapp/railpack-frontend:v0.46.1`) is used for both:

1. **Prepare.** A helper container from that image runs `/railpack prepare` over
   the build context. That is the same filtered context every driver sends, with
   `.dockerignore` applied. Prepare reads files and resolves tool versions, and
   runs nothing from the repository. It needs the network, because it downloads
   mise to resolve versions. It gets an empty environment, and is killed after
   `PIPELINE_RAILPACK_PREPARE_TIMEOUT_MS` (180 s). The info file becomes log
   lines: what was detected, and Railpack's warnings and suggestions.
   `--error-missing-start` is always passed, so an image that would start
   nothing fails here instead of crash-looping after a deploy.
2. **Build.** The plan goes into the helper beside the context
   (`/ibrahim/df/railpack-plan.json`, the folder B2's rewritten Dockerfile uses).
   It is built with
   `--frontend gateway.v0 --opt source=<same image> --opt filename=railpack-plan.json`.
   Everything after that is unchanged: the pool and affinity (B5), the registry
   cache in BuildKit's format (B1), and the tarball kept for scan and push (B3).

One pin for both halves means the plan is always read by the frontend version
that wrote it.

**Cache mounts are renamed per project (§6 rule 1).** Railpack names its
mounts `npm-install`, `apt`, `apt-lists`, `node-modules` and so on. On a shared
buildkitd every project would share them. The plan is rewritten between prepare
and build:
- every cache becomes `<projectId>-<name>`, in the plan's `caches` map and in
  every step that lists it;
- a **pull request gets no cache mounts at all**, for the reason B2 gives none
  (a mount is written by whatever the build runs).

Railpack has a `cache-key` option that looks like it does this. Passed through
`buildctl --opt cache-key=…`, it did **not** change the mount ids (checked
against v0.46.1, below), so the rewrite is the namespace.

Note that BuildKit leaves the mount id out of a step's cache key. Renaming a
mount does not rerun a step whose layer is already cached; the new id is used
the next time that step runs.

**Secrets.** Railpack gives a step its secrets as **environment variables by
name**, not as files a `RUN` mounts. So:
- prepare gets `--env <NAME>=<placeholder>` for each B4 secret, never the
  value — it only records the name in the plan;
- the value reaches BuildKit as the same `--secret` file B4 uses;
- a secret's id must therefore be a variable name, and `{ id: npm-rc, … }` is
  refused with Railpack.

The fork rule from B4 still applies.

**Refused, by name, before any builder runs:**
- a malformed `railpack` value, or a command over 2,000 characters;
- a `configFile` that leaves the context or could read as a flag;
- `ssh` with Railpack (its plan has no ssh mount; use a token in `secrets`);
- `platforms` with Railpack, which is not verified here (use a Dockerfile for a
  multi-platform image).

Each command is a single argv element; no shell parses it on our side.

**Never a fallback.** With no Dockerfile there is nothing for classic to build.
A Railpack step is in `buildKitOnly`: when BuildKit is unavailable it fails and
says so (B4's rule), and `with.builder: classic` refuses it. When Railpack
cannot plan the repository, the build fails with Railpack's own explanation
(the languages it supports, what it found) and the three ways out: `startCmd`,
a `railpack.json`, or a Dockerfile. It never falls back to a Dockerfile the
step did not ask for.

**What it does not change.** The application templates still generate
Dockerfiles; nothing switches to Railpack by itself. Adopting it is a YAML edit
on a pipeline (`railpack: true` and no Dockerfile). Wiring it into the generator
and the New Application wizard is a separate decision. The cache counter (B5)
counts `RUN`/`COPY`/`ADD` lines, and Railpack's progress names its steps by
command (`#14 npm install`), so `steps`/`cached` read low for these builds.

### Verified

- Unit tests (`test/pipelines-railpack.test.ts`, 12):
  - parsing `with.railpack` and its refusals (paths, flags, lengths);
  - the ssh, platform and secret-id conflicts;
  - classic refusing a Railpack build, and no fallback when BuildKit is
    unavailable;
  - the `prepare` and `buildctl` arguments;
  - the plan rewrite, both renamed and removed for a PR;
  - the info lines.
- Unit suites from B1 to B5 still pass: 63 tests across the three files.
- End to end on a local Docker (OrbStack on arm64, `moby/buildkit:v0.18.2`,
  Railpack v0.46.1) through `buildkitBuilder.build`, with a small npm app that
  has no Dockerfile:
  - Railpack detected node and planned 4 cache mounts, logged as
    `ids projE2E-*`. `buildctl du` then listed `projE2E-npm-install`,
    `projE2E-apt`, `projE2E-apt-lists` and `projE2E-node-modules` beside the
    unprefixed ones an earlier hand-run build had left.
  - A `buildCmd` checking `$NPM_TOKEN` printed `TOKEN-SEEN`.
  - The value appeared nowhere in `docker save` or in the image config.
  - The image ran and answered on its port.
  - The same app as a PR build, with a registry tag, had no cache mounts and
    was kept as a 189.5 MB archive for scan and push.
  - A repository holding only a README failed with Railpack's "could not
    determine how to build the app" and the supported-languages list.
- The `cache-key` check, run by hand:
  - The test forced `npm install` to run again (a lockfile change).
  - A plan with renamed caches wrote `projA-npm-install`.
  - The original plan built with `--opt cache-key=projB` reused the shared
    `npm-install` and created no `projB-*` mount.

### Not verified yet

- A full pipeline run with `railpack: true`, and scan, push and signing of a
  Railpack image (the archive path is B3's and unchanged).
- The registry cache (`--import-cache`/`--export-cache`) through the gateway
  frontend. The arguments are the same as a Dockerfile build, but no cache was
  exported in the end-to-end check.
- Stacks other than Node (Python, Go, PHP, static).
- Multi-platform Railpack builds, which stay refused until checked.

