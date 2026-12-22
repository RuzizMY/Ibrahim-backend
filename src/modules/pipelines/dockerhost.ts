import { readFileSync } from 'node:fs'
import type { Readable } from 'node:stream'
import Docker from 'dockerode'
import * as tarStream from 'tar-stream'
import { config } from '../../config.js'
import { currentBuildHost, type RuntimeBuildHost } from './build-host-context.js'

/**
 * The one Docker connection the CI data plane uses, plus the two image helpers
 * every executor needs. Split out of `runner.ts` so job services (§18) and the
 * runner can share them without importing each other.
 */

let dockerClient: Docker | null = null
/** docs/PLATFORM_SETTINGS.md P1 — one client per registry host, rebuilt when the row changes */
const hostClients = new Map<string, { version: string; client: Docker }>()

/**
 * The Docker daemon the current code belongs to: the build host its pipeline run
 * was placed on, else DOCKER_HOST (build-host-context.ts).
 */
export function docker(): Docker {
  const host = currentBuildHost()
  if (host.source === 'env' || !host.id) {
    if (!dockerClient) dockerClient = new Docker(sshKeyOptions()) // socket autodetect (DOCKER_HOST honored)
    return dockerClient
  }
  return dockerClientFor(host)
}

/** A client for one registry host, cached by row version so an edit reconnects. */
export function dockerClientFor(host: RuntimeBuildHost): Docker {
  if (host.source === 'env' || !host.id) return new Docker(sshKeyOptions())
  const cached = hostClients.get(host.id)
  if (cached && cached.version === host.version) return cached.client
  const client = new Docker(dockerOptionsFor(host))
  hostClients.set(host.id, { version: host.version, client })
  return client
}

/**
 * dockerode options for an explicit address. Everything is set explicitly: docker-modem
 * merges its DOCKER_HOST-derived defaults under these, and an env TLS bundle or socket
 * path must not leak onto a different machine.
 */
export function dockerOptionsFor(host: Pick<RuntimeBuildHost, 'dockerHost' | 'sshKey' | 'sshPassphrase'>): Docker.DockerOptions {
  const addr = host.dockerHost?.trim() ?? ''
  if (!addr || addr.startsWith('unix://')) return { socketPath: addr.slice('unix://'.length) || '/var/run/docker.sock' }
  const url = new URL(addr)
  const base = { host: url.hostname, pathPrefix: '/', ca: undefined, cert: undefined, key: undefined } as Docker.DockerOptions
  if (url.protocol === 'ssh:') {
    return {
      ...base,
      protocol: 'ssh',
      port: url.port ? Number(url.port) : 22,
      username: decodeURIComponent(url.username) || undefined,
      sshOptions: host.sshKey ? { privateKey: host.sshKey, ...(host.sshPassphrase ? { passphrase: host.sshPassphrase } : {}) } : {},
    }
  }
  return { ...base, protocol: 'http', port: url.port ? Number(url.port) : 2375 }
}

/**
 * An ssh:// DOCKER_HOST authenticates with an ssh-agent and nothing else, which
 * a server process does not have. `DOCKER_SSH_KEY_PATH` hands the key over
 * directly; host, port and username still come from DOCKER_HOST, and an agent
 * that IS present is still offered alongside it.
 */
function sshKeyOptions(): Docker.DockerOptions | undefined {
  const keyPath = config.DOCKER_SSH_KEY_PATH
  if (!keyPath || !process.env.DOCKER_HOST?.startsWith('ssh://')) return undefined
  let privateKey: Buffer
  try {
    privateKey = readFileSync(keyPath)
  } catch (err) {
    throw new Error(`DOCKER_SSH_KEY_PATH: cannot read ${keyPath}: ${(err as Error).message}`)
  }
  return { sshOptions: { privateKey, passphrase: config.DOCKER_SSH_KEY_PASSPHRASE } }
}

/** runsOn → docker image. Known aliases; anything image-like passes through. */
export function resolveImage(runsOn: string): string {
  const aliases: Record<string, string> = {
    'ubuntu-latest': 'ubuntu:24.04',
    'node-18': 'node:18-bookworm',
    'node-20': 'node:20-bookworm',
    'node-22': 'node:22-bookworm',
    'python-3.11': 'python:3.11-bookworm',
    'python-3.12': 'python:3.12-bookworm',
    'python-3.13': 'python:3.13-bookworm',
    'java-17': 'eclipse-temurin:17-jdk',
    'java-21': 'eclipse-temurin:21-jdk',
    // a JDK alone has no build tool — these are for a repository without a wrapper
    'maven-17': 'maven:3.9-eclipse-temurin-17',
    'maven-21': 'maven:3.9-eclipse-temurin-21',
    'gradle-17': 'gradle:8-jdk17',
    'gradle-21': 'gradle:8-jdk21',
    'go-1.22': 'golang:1.22-bookworm',
    'go-1.23': 'golang:1.23-bookworm',
    rust: 'rust:1-bookworm',
    alpine: 'alpine:3',
  }
  if (aliases[runsOn]) return aliases[runsOn]
  if (runsOn.includes(':') || runsOn.includes('/')) return runsOn
  return config.PIPELINE_DEFAULT_IMAGE
}

/** Where a project's dependency cache is mounted in a job container. */
export const DEP_CACHE_DIR = '/ibrahim-cache'
/** Where a pull-request job sees the default branch's cache, read-only, to copy from. */
export const DEP_CACHE_SEED_DIR = '/ibrahim-cache-seed'

/**
 * docs/CI_GAPS.md G1 — every package manager the runner images ship, aimed at
 * the cache by environment. A variable nothing reads costs nothing.
 *
 * Content caches only: package tarballs, wheels, module zips, compiled build
 * outputs. `node_modules` and virtualenvs are deliberately NOT cached — they are
 * built from the lockfile in seconds once the downloads are local, and a stale
 * one is the classic "works on CI, not on my machine" bug.
 *
 * `XDG_CACHE_HOME` covers pip, uv, poetry, Go's build cache, pnpm's metadata and
 * the browser downloads Cypress and Puppeteer keep under `~/.cache`. Cargo is
 * absent on purpose: `CARGO_HOME` in the official rust image also holds the
 * toolchain proxies, and moving it takes `cargo` off the PATH.
 */
const CACHE_ENV: ReadonlyArray<[string, string]> = [
  // the local repository, for `mvn` and `./mvnw` alike
  ['MAVEN_OPTS', `-Dmaven.repo.local=${DEP_CACHE_DIR}/m2/repository`],
  // where `./mvnw` unpacks the Maven it downloads
  ['MAVEN_USER_HOME', `${DEP_CACHE_DIR}/m2`],
  // dependencies AND the distribution `./gradlew` downloads
  ['GRADLE_USER_HOME', `${DEP_CACHE_DIR}/gradle`],
  ['npm_config_cache', `${DEP_CACHE_DIR}/npm`],
  // pnpm keeps its store under PNPM_HOME/store when PNPM_HOME is set
  ['PNPM_HOME', `${DEP_CACHE_DIR}/pnpm`],
  // yarn 1 reads the cache folder; yarn berry's global cache lives under the global folder
  ['YARN_CACHE_FOLDER', `${DEP_CACHE_DIR}/yarn`],
  ['YARN_GLOBAL_FOLDER', `${DEP_CACHE_DIR}/yarn-berry`],
  ['BUN_INSTALL_CACHE_DIR', `${DEP_CACHE_DIR}/bun`],
  ['GOMODCACHE', `${DEP_CACHE_DIR}/go/mod`],
  ['XDG_CACHE_HOME', `${DEP_CACHE_DIR}/xdg`],
]

/**
 * What a pull-request job may copy out of the default branch's cache: download
 * caches, never the tool HOMES around them. `gradle/` holds `gradle.properties`
 * and `m2/` holds `settings.xml`, which is where a build that writes credentials
 * writes them — so only the subfolders that are pure downloads cross over.
 */
export const DEP_CACHE_SEED_PATHS = [
  'm2/repository',
  'm2/wrapper',
  'gradle/caches',
  'gradle/wrapper',
  'npm',
  'pnpm/store',
  'yarn',
  'yarn-berry/cache',
  'bun',
  'go/mod',
  'xdg',
] as const

export interface DependencyCache {
  binds: string[]
  env: string[]
  /** shell run as root before the first step; null = nothing to prepare */
  prepare: string | null
  /** one line for the job log saying what the job gets */
  describe: string | null
}

const NO_CACHE: DependencyCache = { binds: [], env: [], prepare: null, describe: null }

/**
 * A project's build-tool cache: the mount, the environment that points each
 * tool at it, and the script that readies it.
 *
 * Tools are aimed at the mount by environment rather than by mounting over
 * their home directories, because those differ per image (`gradle:*` keeps its
 * home under `/home/gradle` and symlinks root's to it) and a job may name any
 * image at all.
 *
 * One volume per PROJECT, never shared wider: a cache is something a build can
 * write into and a later build executes from. For the same reason a
 * pull-request run never WRITES it — code nobody has reviewed must not be able
 * to leave a jar behind for the next release build to pick up. It may start
 * from a copy of it (G1), mounted read-only and copied into the container's own
 * filesystem, which is thrown away with the container.
 *
 * An image that runs as somebody other than root gets no cache: the volume is
 * root's, and pointing npm at a folder it cannot write fails the install
 * outright rather than merely running slow.
 */
export function dependencyCache(
  projectId: string,
  trigger: string,
  imageUser: string | null,
  opts: { noCache?: boolean } = {},
): DependencyCache {
  if (!config.PIPELINE_DEP_CACHE) return NO_CACHE
  // a build without cache downloads everything again. The volume is not mounted
  // at all rather than emptied: other builds of this project may be using it.
  if (opts.noCache) return { ...NO_CACHE, describe: 'dependency cache: not used — a build without cache downloads everything again' }
  if (!runsAsRoot(imageUser)) {
    return { ...NO_CACHE, describe: `dependency cache: off — the image runs as ${imageUser}, and the cache belongs to root` }
  }
  const volume = `${config.PIPELINE_DEP_CACHE_VOLUME_PREFIX}-${projectId}`
  const env = CACHE_ENV.map(([k, v]) => `${k}=${v}`)
  if (trigger !== 'pr') {
    return { binds: [`${volume}:${DEP_CACHE_DIR}`], env, prepare: null, describe: 'dependency cache: this project’s, read and written' }
  }
  if (!config.PIPELINE_DEP_CACHE_PR_SEED) return NO_CACHE
  // `cp -a` of what exists; a cache nobody has filled yet is simply empty
  const prepare = [
    `mkdir -p ${DEP_CACHE_DIR}`,
    ...DEP_CACHE_SEED_PATHS.map(
      (p) => `if [ -d ${DEP_CACHE_SEED_DIR}/${p} ]; then mkdir -p "$(dirname ${DEP_CACHE_DIR}/${p})" && cp -a ${DEP_CACHE_SEED_DIR}/${p} ${DEP_CACHE_DIR}/${p}; fi`,
    ),
  ].join('\n')
  return {
    binds: [`${volume}:${DEP_CACHE_SEED_DIR}:ro`],
    env,
    prepare,
    describe: 'dependency cache: a copy of the default branch’s — this pull request’s downloads are not kept',
  }
}

/** Docker's `User`: empty means the image's default, which is root. */
export function runsAsRoot(user: string | null): boolean {
  if (!user) return true
  const name = user.split(':')[0]!.trim()
  return name === '' || name === 'root' || name === '0'
}

/** The user an image runs as (`Config.User`), '' for root. */
export async function imageUser(image: string): Promise<string> {
  const info = await docker().getImage(image).inspect()
  return info.Config?.User ?? ''
}

/**
 * Run a setup script inside a job container (cache seeding, workspace copies):
 * not a step, so no step log of its own — the output comes back for the caller
 * to report when it fails.
 */
export async function execSetup(
  container: Docker.Container,
  script: string,
  opts: { user?: string; maxOutput?: number } = {},
): Promise<{ exitCode: number; output: string }> {
  const cap = opts.maxOutput ?? 16_384
  const exec = await container.exec({
    Cmd: ['/bin/sh', '-c', script],
    ...(opts.user ? { User: opts.user } : {}),
    WorkingDir: '/workspace',
    AttachStdout: true,
    AttachStderr: true,
  })
  const stream = await exec.start({})
  const chunks: Buffer[] = []
  let size = 0
  const sink = {
    write(chunk: Buffer) {
      // keep the head: the first error is the one worth reading
      if (size < cap) chunks.push(chunk)
      size += chunk.length
      return true
    },
  }
  docker().modem.demuxStream(stream, sink as unknown as NodeJS.WritableStream, sink as unknown as NodeJS.WritableStream)
  await new Promise<void>((resolve) => {
    stream.on('end', resolve)
    stream.on('close', resolve)
    stream.on('error', resolve)
  })
  const { ExitCode } = await exec.inspect()
  return { exitCode: ExitCode ?? -1, output: Buffer.concat(chunks).toString('utf8').slice(0, cap).trim() }
}

/**
 * docs/CI_GAPS.md G2 — whether the build daemon speaks BuildKit over the Engine
 * API (1.39, Docker 18.09). Asked once per process; a daemon does not downgrade.
 */
let buildKitProbe: Promise<boolean> | null = null
export function daemonHasBuildKit(): Promise<boolean> {
  buildKitProbe ??= docker()
    .version()
    .then((v) => {
      const [major, minor] = String(v.ApiVersion ?? '0.0').split('.').map(Number)
      return (major ?? 0) > 1 || ((major ?? 0) === 1 && (minor ?? 0) >= 39)
    })
    .catch(() => {
      buildKitProbe = null
      return false
    })
  return buildKitProbe
}

export async function ensureImage(image: string): Promise<void> {
  try {
    await docker().getImage(image).inspect()
  } catch {
    await followDockerStream(await docker().pull(image))
  }
}

export interface DockerStreamEvent {
  stream?: string
  status?: string
  error?: string
}

/**
 * Wait for a pull / build / push stream, and FAIL when the daemon says it failed.
 *
 * The daemon answers 200 as soon as the operation starts and reports a failure
 * afterwards as an `{ "error": … }` line in the body; `followProgress` hands
 * those lines to the progress callback and still finishes without an error. A
 * push the registry refused therefore looked exactly like a push that worked —
 * a green Publish step, and a deploy that asks the cluster for an image nobody
 * has.
 */
export function followDockerStream(
  stream: NodeJS.ReadableStream,
  onEvent?: (event: DockerStreamEvent) => void,
  opts: { buildkit?: boolean } = {},
): Promise<void> {
  // a BuildKit build reports through base64 protobuf `aux` records; dockerode's
  // own follower decodes them into the `stream` lines a classic build writes
  const follower = opts.buildkit
    ? (docker() as unknown as { followProgress: Docker['modem']['followProgress'] })
    : docker().modem
  return new Promise<void>((resolve, reject) => {
    let failure: string | null = null
    follower.followProgress(
      stream,
      (err: Error | null) => (err ? reject(err) : failure ? reject(new Error(failure)) : resolve()),
      (event: DockerStreamEvent) => {
        if (event.error && !failure) failure = event.error
        onEvent?.(event)
      },
    )
  })
}

/**
 * Re-root a tar one level down. Provider tarballs wrap everything in `repo-sha/`,
 * and `container.getArchive({path: '/workspace'})` roots its entries at
 * `workspace/`; both need the first segment removed before the contents can be
 * put somewhere else. `keep` filters entries on the way through — the
 * `docker-build` context applies `.dockerignore` with it (pipelines/dockerignore.ts).
 */
export interface StripTarOptions {
  /** keep an entry? Given the re-rooted path. Absent = keep everything. */
  keep?: (path: string) => boolean
  /** called for every entry `keep` left out, with its size in bytes */
  onSkip?: (path: string, size: number) => void
  /** a hard link whose target was left out — it has no data to point at and is dropped too */
  onBrokenLink?: (path: string, target: string) => void
}

export function stripTarPrefix(source: Readable, opts: StripTarOptions = {}): Readable {
  const extract = tarStream.extract()
  const pack = tarStream.pack()
  const skipped = new Set<string>()
  extract.on('entry', (header, stream, next) => {
    const stripped = header.name.split('/').slice(1).join('/')
    const drop = () => {
      stream.resume()
      stream.on('end', next)
    }
    if (!stripped) return drop()
    if (opts.keep && !opts.keep(stripped)) {
      skipped.add(stripped.replace(/\/+$/, ''))
      opts.onSkip?.(stripped, header.size ?? 0)
      return drop()
    }
    // A HARD link names its target by archive path, so the target carries the
    // same prefix and has to lose it too — otherwise the reader is told to link
    // to `workspace/…`, which no longer exists (esbuild hard-links its binary,
    // so any node_modules with it broke the build context). A symlink's target
    // is relative to the link itself and is left exactly as written.
    const prefix = `${header.name.split('/')[0]}/`
    const linkname =
      header.type === 'link' && header.linkname?.startsWith(prefix)
        ? header.linkname.slice(prefix.length)
        : header.linkname
    if (header.type === 'link' && linkname && skipped.has(linkname.replace(/\/+$/, ''))) {
      opts.onBrokenLink?.(stripped, linkname)
      return drop()
    }
    const entry = pack.entry({ ...header, name: stripped, linkname }, next)
    stream.pipe(entry)
  })
  extract.on('finish', () => pack.finalize())
  extract.on('error', (err) => pack.destroy(err))
  source.pipe(extract)
  return pack
}

/**
 * Read ONE file out of a container by absolute path. Returns null when it does
 * not exist — a missing file is a normal outcome (the tool wrote nothing), not a
 * transport failure. `maxBytes` is a hard stop: a scanner asked for JSON should
 * not be able to hand back a gigabyte of it.
 */
export async function readFileFromContainer(
  container: Docker.Container,
  path: string,
  maxBytes: number,
): Promise<string | null> {
  let archive: Readable
  try {
    archive = (await container.getArchive({ path })) as unknown as Readable
  } catch {
    return null
  }
  const chunks: Buffer[] = []
  let bytes = 0
  let truncated = false
  const extract = tarStream.extract()
  await new Promise<void>((resolve, reject) => {
    extract.on('entry', (header, stream, next) => {
      if (header.type !== 'file') {
        stream.resume()
        stream.on('end', next)
        return
      }
      stream.on('data', (chunk: Buffer) => {
        if (bytes >= maxBytes) {
          truncated = true
          return
        }
        bytes += chunk.byteLength
        chunks.push(chunk)
      })
      stream.on('end', next)
      stream.on('error', () => next())
    })
    extract.on('finish', resolve)
    extract.on('error', reject)
    archive.pipe(extract)
  })
  if (truncated) return null
  return chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : null
}
