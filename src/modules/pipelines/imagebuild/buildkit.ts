import { createWriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough, Transform, type Readable } from 'node:stream'
import * as tarStream from 'tar-stream'
import { config } from '../../../config.js'
import { acquireBuildSlot, buildHostId } from '../buildlock.js'
import { currentBuildHost } from '../build-host-context.js'
import { docker, ensureImage, followDockerStream, readFileFromContainer } from '../dockerhost.js'
import { registryRepository, splitRef } from '../layercache.js'
import { archiveSize, newArchivePath, removeArchive, type ImageArchive } from './archive.js'
import { withCacheMounts } from './cachemounts.js'
import { buildKitOnly, isMultiPlatform, normalizeSshKey } from './features.js'
import { eligibleBuilders, isDown, markDown, rankBuilders, resolvePool, type Builder } from './pool.js'
import { classicBuilder } from './classic.js'
import { PLAN_FILE, prepareRailpackPlan } from './railpack.js'
import { buildContextSource, describeContextStats } from './context.js'
import type { ImageBuilder, ImageBuildIO, ImageBuildRequest, ImageBuildResult, RegistryAuth } from './types.js'

/**
 * docs/BUILDKIT.md B1 — build with a buildkitd service instead of the Docker
 * daemon's classic builder.
 *
 * dockerode cannot drive BuildKit: a BuildKit build calls its client back over
 * a gRPC session (registry credentials, context, secrets) that dockerode never
 * opens. `buildctl` does, so each build runs `buildctl` in a short-lived helper
 * container on the Docker host:
 *
 *   1. the filtered build context (the same `.dockerignore` rules as classic)
 *      and a registry `config.json` are copied into the helper — credentials
 *      as a FILE, never an environment variable, never in a log line;
 *   2. the helper checks buildkitd answers (`buildctl debug workers`) and exits
 *      75 when it does not, which sends this build to the classic builder
 *      instead of failing it;
 *   3. `buildctl build --output type=docker` writes the image as a tarball to
 *      stdout, which is streamed straight into the daemon's `docker load` —
 *      so `docker-push`, `scan` and signing find the image exactly where the
 *      classic builder left it. (B3 replaces the load with a direct push.)
 *
 * buildkitd runs builds in parallel safely, so the lock here is N slots per
 * buildkitd (PIPELINE_BUILDKIT_CONCURRENCY), not the classic builder's one.
 */

/**
 * B3 — does a build of this tag stay a tarball on the worker (scanned and
 * pushed from there) rather than going into the daemon? Only when the tag names
 * a registry: `web:abc` or a Docker Hub `acme/web` keep loading as in B1.
 */
export function buildsToArchive(tag: string): boolean {
  return config.PIPELINE_BUILDKIT_PUSH_DIRECT && registryRepository(tag) !== null
}

/** exit code the helper uses for "buildkitd could not be reached" */
export const BUILDKIT_UNREACHABLE = 75

const ROOT = '/ibrahim'
/** how long a stopped buildctl helper gets to exit before the step gives up waiting on the daemon */
export const STOP_GRACE_MS = 30_000

const CACHE_EXPORT_PREFIX = 'type=registry,ref='
/** how the registry cache is written; see `buildctlArgs` */
export const CACHE_EXPORT_OPTS = 'mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true'

/**
 * The registry cache BuildKit reads and writes. Its own tag, never the classic
 * `:buildcache`: the two formats differ (a cache manifest vs. an image), and
 * sharing one tag would have each driver overwrite the other's cache whenever
 * a pipeline switches builder.
 */
export function buildkitCacheRef(cacheRef: string): string {
  const { repo, tag } = splitRef(cacheRef)
  return `${repo}:${tag}-buildkit`
}

export interface BuildctlArgsInput {
  dockerfile: string
  tag: string
  cacheRef: string | null
  writesCache: boolean
  /** B2 — the Dockerfile was rewritten with cache mounts and sits in its own folder */
  rewrittenDockerfile?: boolean
  /** B4 — secret ids; each value is a file at /ibrahim/secrets/<id> */
  secretIds?: string[]
  /** B4 — ssh id; its key is the file /ibrahim/ssh/<id> */
  sshId?: string | null
  platforms?: string[]
  /** B6 — build /ibrahim/df/railpack-plan.json with this Railpack frontend image instead of a Dockerfile */
  railpackFrontend?: string | null
  /** a build without cache: no import, BuildKit's own cache off, the export still refreshes it */
  noCache?: boolean
}

/** `buildctl build` arguments, after the global flags. Pure, so the shape is tested. */
export function buildctlArgs(input: BuildctlArgsInput): string[] {
  const args = input.railpackFrontend
    ? [
        // B6 — Railpack is a gateway frontend: BuildKit pulls it and it turns the plan into LLB
        '--frontend',
        'gateway.v0',
        '--opt',
        `source=${input.railpackFrontend}`,
        '--local',
        `context=${ROOT}/ctx`,
        '--local',
        `dockerfile=${ROOT}/df`,
        '--opt',
        `filename=${PLAN_FILE}`,
      ]
    : [
        '--frontend',
        'dockerfile.v0',
        '--local',
        `context=${ROOT}/ctx`,
        '--local',
        input.rewrittenDockerfile ? `dockerfile=${ROOT}/df` : `dockerfile=${ROOT}/ctx`,
        '--opt',
        `filename=${input.rewrittenDockerfile ? 'Dockerfile' : input.dockerfile}`,
      ]
  args.push('--progress', 'plain')
  if (input.cacheRef) {
    const ref = buildkitCacheRef(input.cacheRef)
    if (!input.noCache) args.push('--import-cache', `type=registry,ref=${ref}`)
    // a pull request reads the cache and never writes it (docs/CI_GAPS.md G2).
    // Written as an ordinary OCI image manifest (`image-manifest=true`): the
    // default is an index whose config is a cache blob, which several registries
    // accept on push and then refuse to serve, so every import read "not found".
    // `ignore-error`: the cache is a speed-up — a registry that times out while
    // it is being written must not fail a build whose image is already done.
    if (input.writesCache) args.push('--export-cache', `${CACHE_EXPORT_PREFIX}${ref},${CACHE_EXPORT_OPTS}`)
  }
  if (input.noCache) args.push('--no-cache')
  // B4 — files, never values: a secret on the command line would be in `ps`
  for (const id of input.secretIds ?? []) args.push('--secret', `id=${id},src=${ROOT}/secrets/${id}`)
  if (input.sshId) args.push('--ssh', `${input.sshId}=${ROOT}/ssh/${input.sshId}`)
  const platforms = input.platforms ?? []
  if (platforms.length > 0) args.push('--opt', `platform=${platforms.join(',')}`)
  // no dest: the tarball goes to stdout. One platform is a docker archive (it
  // can be loaded); several are an image index, which only OCI carries.
  args.push('--output', `${isMultiPlatform(platforms) ? 'type=oci' : 'type=docker'},name=${input.tag}`)
  return args
}

/**
 * The helper's program. Global flags are constants chosen here (TLS file
 * paths), never anything a pipeline wrote; the build's own arguments arrive as
 * "$@", so nothing user-supplied is ever parsed by the shell.
 */
export function helperScript(tls: boolean): string {
  const flags = tls
    ? `--tlscacert ${ROOT}/certs/ca.pem --tlscert ${ROOT}/certs/cert.pem --tlskey ${ROOT}/certs/key.pem`
    : ''
  return [
    `if ! out=$(buildctl ${flags} debug workers 2>&1 >/dev/null); then`,
    `  printf '%s\\n' "$out" >&2`,
    `  exit ${BUILDKIT_UNREACHABLE}`,
    'fi',
    `exec buildctl ${flags} build "$@"`,
  ].join('\n')
}

/** a Docker `config.json` holding one registry login, or null when there is none */
export function registryConfigJson(auth: RegistryAuth | undefined, tag: string): string | null {
  if (!auth?.password) return null
  const server = auth.serveraddress.trim() || registryRepository(tag)?.split('/')[0] || ''
  if (!server) return null
  const host = server.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return JSON.stringify({ auths: { [host]: { auth: Buffer.from(`${auth.username}:${auth.password}`).toString('base64') } } })
}

/**
 * Split a non-TTY attach stream into stdout and stderr. Each frame is an 8-byte
 * header (stream type, 3 zero bytes, big-endian length) then the payload.
 * docker-modem's `demuxStream` ignores backpressure; an image tarball of a
 * gigabyte or more cannot be buffered in memory waiting for `docker load`, so
 * this awaits every stdout write.
 */
export async function demuxFrames(
  source: AsyncIterable<Buffer | string>,
  onStdout: (chunk: Buffer) => Promise<void>,
  onStderr: (chunk: Buffer) => void,
): Promise<void> {
  let pending = Buffer.alloc(0)
  for await (const piece of source) {
    pending = pending.length === 0 ? Buffer.from(piece) : Buffer.concat([pending, Buffer.from(piece)])
    while (pending.length >= 8) {
      const size = pending.readUInt32BE(4)
      if (pending.length < 8 + size) break
      const kind = pending[0]
      const payload = pending.subarray(8, 8 + size)
      pending = pending.subarray(8 + size)
      if (kind === 1) await onStdout(payload)
      else if (kind === 2) onStderr(payload)
    }
  }
}

/** splits bytes into lines; the last partial line waits for more */
function lineSplitter(onLine: (line: string) => void): { push(chunk: Buffer): void; end(): void } {
  let rest = ''
  return {
    push(chunk) {
      const text = rest + chunk.toString('utf8')
      const lines = text.split('\n')
      rest = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) onLine(line.trimEnd())
    },
    end() {
      if (rest.trim()) onLine(rest.trimEnd())
      rest = ''
    },
  }
}

async function tlsFiles(): Promise<Record<string, Buffer> | null> {
  const dir = config.PIPELINE_BUILDKIT_TLS_DIR.trim()
  if (!dir) return null
  const files: Record<string, Buffer> = {}
  for (const name of ['ca.pem', 'cert.pem', 'key.pem']) files[name] = await readFile(join(dir, name))
  return files
}

/**
 * What BuildKit builds when it is not the context's own Dockerfile: a
 * Dockerfile rewritten with cache mounts (B2), or a Railpack plan (B6). It
 * sits in its own folder beside the context, so the context is never edited.
 */
interface BuildDefinition {
  name: string
  body: string
}

/** the folders, registry login and TLS files the helper needs before it starts */
function setupTar(
  registryConfig: string | null,
  tls: Record<string, Buffer> | null,
  definition: BuildDefinition | null,
  secrets: ImageBuildRequest['secrets'] = [],
  ssh: ImageBuildRequest['ssh'] = null,
): Readable {
  const pack = tarStream.pack()
  pack.entry({ name: 'ibrahim/', type: 'directory', mode: 0o755 })
  pack.entry({ name: 'ibrahim/ctx/', type: 'directory', mode: 0o755 })
  pack.entry({ name: 'ibrahim/auth/', type: 'directory', mode: 0o700 })
  pack.entry({ name: 'ibrahim/auth/config.json', mode: 0o600 }, registryConfig ?? '{}')
  if (tls) {
    pack.entry({ name: 'ibrahim/certs/', type: 'directory', mode: 0o700 })
    for (const [name, body] of Object.entries(tls)) pack.entry({ name: `ibrahim/certs/${name}`, mode: 0o600 }, body)
  }
  if (definition !== null) {
    pack.entry({ name: 'ibrahim/df/', type: 'directory', mode: 0o755 })
    pack.entry({ name: `ibrahim/df/${definition.name}`, mode: 0o644 }, definition.body)
  }
  // B4 — readable by the helper only; buildkitd reads them over the session,
  // for the one RUN that mounts them
  if (secrets.length > 0) {
    pack.entry({ name: 'ibrahim/secrets/', type: 'directory', mode: 0o700 })
    for (const s of secrets) pack.entry({ name: `ibrahim/secrets/${s.id}`, mode: 0o600 }, s.value)
  }
  if (ssh) {
    pack.entry({ name: 'ibrahim/ssh/', type: 'directory', mode: 0o700 })
    pack.entry({ name: `ibrahim/ssh/${ssh.id}`, mode: 0o600 }, normalizeSshKey(ssh.key))
  }
  pack.finalize()
  return pack
}

export const buildkitBuilder: ImageBuilder = {
  name: 'buildkit',
  async build(req: ImageBuildRequest, io: ImageBuildIO): Promise<ImageBuildResult> {
    // B4 — a build that needs BuildKit is refused rather than handed to a
    // builder that would build something else (or fail on `--mount`)
    const only = buildKitOnly(req)
    const fallBack = (reason: string): Promise<ImageBuildResult> => {
      if (only.length > 0) {
        io.log('stderr', `docker build stopped — this build needs BuildKit for ${only.join(', ')}, and ${reason}`)
        return Promise.resolve({ ok: false })
      }
      io.log('system', `image builder: ${reason} — building with the classic builder`)
      io.note?.({ fallback: reason })
      return classicBuilder.build(req, io)
    }

    const pool = await resolvePool()
    for (const problem of pool.problems) io.log('system', `image builder: ${problem}`)
    if (pool.builders.length === 0) {
      const host = currentBuildHost()
      return fallBack(
        pool.problems.length > 0
          ? 'no BuildKit builder could be found'
          : host.source === 'registry'
            ? `build host ${host.name} has no BuildKit address`
            : 'PIPELINE_BUILDKIT_ADDR is not set',
      )
    }
    const eligible = eligibleBuilders(pool.builders, req.workspaceId)
    if (eligible.length === 0) return fallBack('no BuildKit builder serves this workspace')

    let tls: Record<string, Buffer> | null
    try {
      tls = await tlsFiles()
    } catch (err) {
      return fallBack(`its TLS files are unreadable (${(err as Error).message})`)
    }

    // an image index cannot be loaded into the Docker host; it has to go to a registry
    if (isMultiPlatform(req.platforms) && !buildsToArchive(req.tag)) {
      io.log(
        'stderr',
        `docker build stopped — ${req.platforms.length} platforms make an image index, which only a registry can hold: ` +
          (config.PIPELINE_BUILDKIT_PUSH_DIRECT
            ? `tag the image with a registry host (e.g. registry.example.com/team/app:tag), not ${req.tag}`
            : 'PIPELINE_BUILDKIT_PUSH_DIRECT is off on this deployment'),
      )
      return { ok: false }
    }

    const context = await buildContextSource(req.container, req.contextSegments, req.dockerfile)
    let definition: BuildDefinition | null
    if (req.railpack) {
      const prepared = await prepareRailpackPlan(req, io, context, req.railpack)
      if (!prepared.ok) return { ok: false }
      definition = { name: PLAN_FILE, body: prepared.plan }
    } else {
      const mounts = await cacheMountsFor(req, io)
      definition = mounts === null ? null : { name: 'Dockerfile', body: mounts }
    }
    await ensureImage(config.PIPELINE_BUILDKIT_IMAGE)

    // B5 — the project's usual builder first, so its cache is warm; another
    // one if that one is busy for too long; the next one if it does not answer
    const unreachable: string[] = []
    let queueMs = 0
    let chosen: Builder | null = null
    let spilled = false
    let target: { dir: string; path: string } | null = null
    for (;;) {
      const order = rankBuilders(
        eligible.filter((b) => !unreachable.includes(b.name)),
        req.projectId,
        isDown,
      )
      if (order.length === 0) {
        io.note?.({ queueMs })
        return fallBack(`no BuildKit builder answered (${unreachable.join(', ')})`)
      }
      // buildkitd builds in parallel safely; the slots only stop one builder
      // being handed more builds than its host can carry
      io.jobClock?.pause()
      const taken = await takeBuilder(order, io).finally(() => io.jobClock?.resume())
      queueMs += taken.waitedMs
      if (!taken.ok) {
        io.note?.({ builder: 'buildkit', queueMs })
        io.log(
          'stderr',
          taken.reason === 'canceled'
            ? 'docker build stopped — the run was canceled while waiting for BuildKit'
            : `docker build stopped — waited ${Math.round(queueMs / 1000)}s for BuildKit and it never freed up (limit: PIPELINE_DOCKER_SLOT_WAIT_MS)`,
        )
        return { ok: false }
      }
      if (taken.waitedMs >= 1_000) io.log('system', `got BuildKit after ${Math.round(taken.waitedMs / 1000)}s`)
      const preferred = order[0]!
      spilled = taken.builder.name !== preferred.name
      if (pool.builders.length > 1) {
        io.log(
          'system',
          spilled
            ? `builder: ${taken.builder.name} — this project's usual builder, ${preferred.name}, stayed busy (its local cache is not here; the registry cache still is)`
            : `builder: ${taken.builder.name}`,
        )
      }

      // B3 — an image with a registry to go to is kept as a tarball on the
      // worker and pushed from there; the daemon never holds it. One with no
      // registry (`web:abc`) has nowhere else to live, so it is loaded as before.
      target = buildsToArchive(req.tag) ? await newArchivePath() : null

      let outcome: 'built' | 'failed' | 'unreachable'
      try {
        outcome = await runHelper(req, io, { addr: taken.builder.addr, tls, context, definition, archivePath: target?.path ?? null })
      } finally {
        await taken.held.release()
      }
      if (target && outcome !== 'built') await removeArchive(target)
      if (outcome === 'unreachable') {
        markDown(taken.builder.name)
        unreachable.push(taken.builder.name)
        io.log('system', `image builder: ${taken.builder.name} could not be reached${order.length > 1 ? ' — trying the next builder' : ''}`)
        continue
      }
      chosen = taken.builder
      io.note?.({ builder: 'buildkit', name: chosen.name, queueMs, spilled })
      if (outcome === 'failed') return { ok: false }
      break
    }
    let archive: ImageArchive | null = null
    if (target) {
      archive = {
        tag: req.tag,
        path: target.path,
        dir: target.dir,
        bytes: await archiveSize(target.path),
        index: isMultiPlatform(req.platforms),
        platforms: req.platforms,
      }
      io.log('system', `image ${req.tag} kept for scan and push (${(archive.bytes / 1_048_576).toFixed(1)} MB) — not loaded into the Docker host`)
    }
    // the cache went to the registry during the build; nothing for docker-push to publish
    return { ok: true, imageRef: req.tag, cacheToPublish: null, archive }
  },
}

/**
 * B2 — the generated Dockerfile with package-manager cache mounts, or null to
 * build the one in the context as it is. Read from the job container, rewritten
 * here, and handed to the helper beside the context: the context and the copy
 * in the job are untouched, so a fall back to classic builds the plain file.
 */
async function cacheMountsFor(req: ImageBuildRequest, io: ImageBuildIO): Promise<string | null> {
  if (!req.cacheScope || !config.PIPELINE_BUILDKIT_CACHE_MOUNTS) return null
  const path = ['/workspace', ...req.contextSegments, req.dockerfile].join('/')
  const text = await readFileFromContainer(req.container, path, 256 * 1024)
  if (text === null) return null
  const rewrite = withCacheMounts(text, req.cacheScope)
  if (!rewrite) return null
  io.log('system', `cache mounts: the install keeps its package cache between builds (${rewrite.ids.length} mounts, ids ${req.cacheScope}-*)`)
  return rewrite.dockerfile
}

type Taken =
  | { ok: true; builder: Builder; held: { release(): Promise<void> }; waitedMs: number }
  | { ok: false; reason: 'canceled' | 'timeout'; waitedMs: number }

/**
 * A build slot on the first builder in `order` that has one. For the first
 * PIPELINE_BUILDKIT_SPILL_AFTER_MS only the preferred builder is asked: a few
 * seconds in a queue cost less than a cold cache. After that, any builder.
 */
export async function takeBuilder(order: Builder[], io: Pick<ImageBuildIO, 'redis' | 'isCanceled' | 'log'>): Promise<Taken> {
  const startedAt = Date.now()
  let lastLog = 0
  let logs = 0
  for (;;) {
    const waited = Date.now() - startedAt
    const candidates = waited < config.PIPELINE_BUILDKIT_SPILL_AFTER_MS ? order.slice(0, 1) : order
    for (const builder of candidates) {
      const slot = await acquireBuildSlot({
        redis: io.redis,
        // a registry build host's buildkitd is scoped by the host: two hosts may both
        // name their own container `tcp://buildkitd:1234` (docs/PLATFORM_SETTINGS.md P1)
        host: buildHostId(`buildkit+${currentBuildHost().id ? `${currentBuildHost().id}|` : ''}${builder.addr}`),
        slots: builder.concurrency,
        maxWaitMs: 0,
        isCanceled: () => io.isCanceled(),
        onLockError: (err) => io.log('system', `build lock unavailable (${err.message.split('\n')[0]}) — building without it`),
      })
      if (slot.acquired) return { ok: true, builder, held: slot.held, waitedMs: Date.now() - startedAt }
    }
    const now = Date.now() - startedAt
    if (now >= config.PIPELINE_DOCKER_SLOT_WAIT_MS) return { ok: false, reason: 'timeout', waitedMs: now }
    if (await io.isCanceled().catch(() => false)) return { ok: false, reason: 'canceled', waitedMs: now }
    if (now - lastLog >= 15_000 || logs === 0) {
      lastLog = now
      io.log(
        'system',
        logs++ === 0
          ? `waiting for BuildKit — ${order.length > 1 ? `${order[0]!.name} is` : 'it is'} running as many builds as allowed`
          : `still waiting for BuildKit (${Math.round(now / 1000)}s)`,
      )
    }
    await new Promise((r) => setTimeout(r, 1_000))
  }
}

async function runHelper(
  req: ImageBuildRequest,
  io: ImageBuildIO,
  opts: {
    addr: string
    tls: Record<string, Buffer> | null
    context: Awaited<ReturnType<typeof buildContextSource>>
    /** a rewritten Dockerfile or a Railpack plan, or null to build the context's Dockerfile */
    definition: BuildDefinition | null
    /** B3 — write the image tarball here instead of loading it into the daemon */
    archivePath: string | null
  },
): Promise<'built' | 'failed' | 'unreachable'> {
  const args = buildctlArgs({
    dockerfile: req.dockerfile,
    tag: req.tag,
    cacheRef: req.cacheRef,
    writesCache: req.writesCache,
    rewrittenDockerfile: opts.definition !== null,
    railpackFrontend: req.railpack ? config.PIPELINE_RAILPACK_FRONTEND : null,
    secretIds: req.secrets.map((s) => s.id),
    sshId: req.ssh?.id ?? null,
    platforms: req.platforms,
    noCache: req.noCache,
  })
  if (req.secrets.length > 0) io.log('system', `build secrets: ${req.secrets.map((s) => s.id).join(', ')} (mounted per RUN, never stored in the image)`)
  if (req.ssh) io.log('system', `ssh: key mounted as "${req.ssh.id}" for RUN --mount=type=ssh`)
  if (req.platforms.length > 0) io.log('system', `platforms: ${req.platforms.join(', ')}`)
  if (req.cacheRef) {
    io.log(
      'system',
      req.noCache
        ? `layer cache: not read — a build without cache${req.writesCache ? `; this build refreshes ${buildkitCacheRef(req.cacheRef)}` : ''}`
        : `layer cache: ${buildkitCacheRef(req.cacheRef)}${req.writesCache ? '' : ' (read only — pull request)'}`,
    )
  }
  const helper = await docker().createContainer({
    Image: config.PIPELINE_BUILDKIT_IMAGE,
    Entrypoint: ['/bin/sh', '-c', helperScript(opts.tls !== null), 'ibrahim-buildctl'],
    Cmd: args,
    Env: [`BUILDKIT_HOST=${opts.addr}`, `DOCKER_CONFIG=${ROOT}/auth`],
    WorkingDir: ROOT,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    HostConfig: {
      AutoRemove: false,
      ...(currentBuildHost().buildkitNetwork ? { NetworkMode: currentBuildHost().buildkitNetwork } : {}),
    },
    Labels: { ...io.labels, 'ibrahim.role': 'buildctl' },
  })
  let stopReason: string | null = null
  let watch: NodeJS.Timeout | null = null
  try {
    await helper.putArchive(setupTar(registryConfigJson(req.registryAuth, req.tag), opts.tls, opts.definition, req.secrets, req.ssh), {
      path: '/',
    })

    const { stream: ctxStream, source, stats } = await opts.context.open()
    let sentBytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _e, done) {
        sentBytes += chunk.length
        done(null, chunk)
      },
    })
    source.on('error', (err) => meter.destroy(err))
    ctxStream.on('error', (err) => meter.destroy(err))
    await helper.putArchive(ctxStream.pipe(meter), { path: `${ROOT}/ctx` })
    for (const line of describeContextStats(stats)) io.log('system', line)
    io.log('system', `build context ready (${(sentBytes / 1_048_576).toFixed(1)} MB) — building with BuildKit`)

    const attached = (await helper.attach({ stream: true, stdout: true, stderr: true })) as unknown as Readable

    // the image tarball, loaded into the daemon as it arrives; started on the
    // first byte so a build that writes nothing never opens an empty load
    let load: { pass: PassThrough; done: Promise<void> } | null = null
    const startLoad = () => {
      const pass = new PassThrough({ highWaterMark: 4 * 1_048_576 })
      const done = opts.archivePath
        ? new Promise<void>((resolve, reject) => {
            const file = createWriteStream(opts.archivePath!)
            file.on('finish', resolve)
            file.on('error', reject)
            pass.on('error', reject)
            pass.pipe(file)
          })
        : docker()
            .loadImage(pass)
            .then((s) => followDockerStream(s as unknown as NodeJS.ReadableStream))
      done.catch(() => {})
      return { pass, done }
    }
    const progress = lineSplitter((line) => io.log('stdout', line.slice(0, 4000)))
    const demuxed = demuxFrames(
      attached,
      async (chunk) => {
        load ??= startLoad()
        if (!load.pass.write(chunk)) await new Promise<void>((resolve) => load!.pass.once('drain', resolve))
      },
      (chunk) => progress.push(chunk),
    )

    await helper.start()
    const startedAt = Date.now()
    // Stopping the build = ending the buildctl client: buildkitd cancels a solve
    // whose session went away. The kill is RETRIED every tick until the helper is
    // gone — on a starved Docker host one kill can fail or time out, and a single
    // swallowed attempt is how a build kept running 35 minutes past its timeout
    // while holding a build-host slot. And once stopped, the wait below is
    // bounded: a daemon that will not report the container's exit must not keep
    // this step (and the run) `building` forever.
    let stoppedAt = 0
    let wakeStopped: () => void = () => {}
    const stopped = new Promise<void>((resolve) => (wakeStopped = resolve))
    const stop = (reason: string) => {
      if (!stopReason) {
        stopReason = reason
        stoppedAt = Date.now()
        io.log('stderr', `${reason} — stopping BuildKit`)
        wakeStopped()
      }
      void helper.kill().catch((err: { statusCode?: number }) => {
        // 304/404/409: already stopped or gone — nothing left to kill
        if (err?.statusCode && [304, 404, 409].includes(err.statusCode)) return
        void helper.remove({ force: true }).catch(() => {})
      })
    }
    const check = () => {
      if (stopReason) return stop(stopReason)
      if (io.jobClock ? io.jobClock.remaining() <= 0 : Date.now() - startedAt > config.PIPELINE_JOB_TIMEOUT_MS) {
        return stop(`docker build stopped — past the job timeout (${config.PIPELINE_JOB_TIMEOUT_MS}ms)`)
      }
      void io.isCanceled().then((canceled) => {
        if (canceled) stop('docker build stopped — the run was canceled')
      })
    }
    watch = setInterval(check, 10_000)
    // the job deadline is acted on the moment it fires, not up to a tick later
    void io.jobClock?.whenExpired().then(() => stop(`docker build stopped — past the job timeout (${config.PIPELINE_JOB_TIMEOUT_MS}ms)`))

    const finished = Promise.all([helper.wait() as Promise<{ StatusCode: number }>, demuxed]).then(([w]) => w)
    finished.catch(() => {})
    const abandoned = stopped.then(
      () => new Promise<'abandoned'>((resolve) => setTimeout(() => resolve('abandoned'), STOP_GRACE_MS)),
    )
    const settled = await Promise.race([finished, abandoned])
    progress.end()
    const loading = load as { pass: PassThrough; done: Promise<void> } | null
    loading?.pass.end()

    if (settled === 'abandoned') {
      attached.destroy()
      io.log(
        'stderr',
        `BuildKit did not stop within ${Math.round(STOP_GRACE_MS / 1000)}s of being told to (${Math.round((Date.now() - stoppedAt) / 1000)}s) — giving up on it; the Docker host is not answering`,
      )
      return 'failed'
    }
    const { StatusCode } = settled
    if (stopReason) return 'failed'
    if (StatusCode === BUILDKIT_UNREACHABLE) return 'unreachable'
    if (StatusCode !== 0) {
      io.log('stderr', `buildctl exited ${StatusCode}`)
      return 'failed'
    }
    if (!loading) {
      io.log('stderr', 'BuildKit finished but sent no image to load')
      return 'failed'
    }
    try {
      await loading.done
    } catch (err) {
      io.log(
        'stderr',
        opts.archivePath
          ? `writing the image to the worker failed: ${(err as Error).message.split('\n')[0]}`
          : `loading the image into the Docker host failed: ${(err as Error).message.split('\n')[0]}`,
      )
      return 'failed'
    }
    if (!opts.archivePath) io.log('system', `image ${req.tag} loaded into the Docker host`)
    return 'built'
  } finally {
    if (watch) clearInterval(watch)
    // bounded for the same reason as the wait: the run's reaper removes it later by label
    await Promise.race([
      helper.remove({ force: true }).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, STOP_GRACE_MS).unref()),
    ])
  }
}
