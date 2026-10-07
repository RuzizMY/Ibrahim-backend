import { readFileSync } from 'node:fs'
import type { Readable } from 'node:stream'
import Docker from 'dockerode'
import * as tarStream from 'tar-stream'
import { config } from '../../config.js'

/**
 * The one Docker connection the CI data plane uses, plus the two image helpers
 * every executor needs. Split out of `runner.ts` so job services (§18) and the
 * runner can share them without importing each other.
 */

let dockerClient: Docker | null = null

export function docker(): Docker {
  if (!dockerClient) dockerClient = new Docker(sshKeyOptions()) // socket autodetect (DOCKER_HOST honored)
  return dockerClient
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

/**
 * A project's build-tool cache: the mount, and the environment that points each
 * tool at it.
 *
 * Tools are aimed at the mount by environment rather than by mounting over
 * their home directories, because those differ per image (`gradle:*` keeps its
 * home under `/home/gradle` and symlinks root's to it) and a job may name any
 * image at all. A variable nothing reads costs nothing.
 *
 * One volume per PROJECT, never shared wider: a cache is something a build can
 * write into and a later build executes from. For the same reason a
 * pull-request run gets none — code nobody has reviewed must not be able to
 * leave a jar behind for the next release build to pick up.
 */
export function dependencyCache(projectId: string, trigger: string): { binds: string[]; env: string[] } {
  if (!config.PIPELINE_DEP_CACHE || trigger === 'pr') return { binds: [], env: [] }
  return {
    binds: [`${config.PIPELINE_DEP_CACHE_VOLUME_PREFIX}-${projectId}:${DEP_CACHE_DIR}`],
    env: [
      // the local repository, for `mvn` and `./mvnw` alike
      `MAVEN_OPTS=-Dmaven.repo.local=${DEP_CACHE_DIR}/m2/repository`,
      // where `./mvnw` unpacks the Maven it downloads
      `MAVEN_USER_HOME=${DEP_CACHE_DIR}/m2`,
      // dependencies AND the distribution `./gradlew` downloads
      `GRADLE_USER_HOME=${DEP_CACHE_DIR}/gradle`,
    ],
  }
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
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let failure: string | null = null
    docker().modem.followProgress(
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
 * put somewhere else.
 */
export function stripTarPrefix(source: Readable): Readable {
  const extract = tarStream.extract()
  const pack = tarStream.pack()
  extract.on('entry', (header, stream, next) => {
    const stripped = header.name.split('/').slice(1).join('/')
    if (!stripped) {
      stream.resume()
      stream.on('end', next)
      return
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
