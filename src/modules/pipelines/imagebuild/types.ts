import type Docker from 'dockerode'
import type { Redis } from 'ioredis'
import type { JobDeadline } from '../deadline.js'
import type { ImageArchive } from './archive.js'
import type { RailpackSpec } from './railpack.js'

/**
 * docs/BUILDKIT.md — the seam between the `docker-build` step and whatever
 * builds the image. The step decides WHAT to build (tag, folder, Dockerfile,
 * cache rules); a driver decides HOW. `classic` is the dockerode classic
 * builder; `buildkit` (B1) drives a buildkitd service through `buildctl`.
 */

export type ImageBuilderName = 'classic' | 'buildkit'

export type BuildLogStream = 'system' | 'stdout' | 'stderr'

export interface RegistryAuth {
  username: string
  password: string
  serveraddress: string
}

export interface ImageBuildRequest {
  /** B5 — routes the build to a builder (affinity) and picks which builders it may use (tenancy) */
  projectId: string
  workspaceId: string
  /** the job container holding the checkout at /workspace */
  container: Docker.Container
  /** `with.context` split into safe segments (no `..`), relative to /workspace */
  contextSegments: string[]
  /** the Dockerfile's name inside the context folder */
  dockerfile: string
  /** the image reference to produce */
  tag: string
  /** `<repo>:buildcache` to build from, or null when there is no registry cache */
  cacheRef: string | null
  /** may this build write the cache? false for pull requests */
  writesCache: boolean
  /**
   * prefix for the BuildKit cache-mount ids of a generated Dockerfile (B2) —
   * the project id, so no two projects share a mount. null for a pull request:
   * a mount is written by whatever the build runs, and a PR must not leave
   * files a release build then installs from.
   */
  cacheScope: string | null
  registryAuth: RegistryAuth | undefined
  /**
   * B4 — values for `RUN --mount=type=secret,id=…`, already resolved from the
   * pipeline's secrets. Only BuildKit can mount them: a request carrying any
   * B4 feature is refused rather than built by the classic builder.
   */
  secrets: { id: string; value: string }[]
  /** B4 — a private key for `RUN --mount=type=ssh` (id `default` unless named) */
  ssh: { id: string; key: string } | null
  /** B4 — target platforms; more than one makes an image index */
  platforms: string[]
  /**
   * B6 — build with Railpack instead of a Dockerfile; `dockerfile` is then
   * unused. BuildKit only: there is no Dockerfile for classic to build.
   */
  railpack: RailpackSpec | null
  /** a build without cache was asked for: read no cache, still write it (CommitRef.noCache) */
  noCache?: boolean
}

export interface ImageBuildIO {
  log(stream: BuildLogStream, line: string): void
  isCanceled(): Promise<boolean>
  /** the job's timeout clock; a driver pauses it while it queues for a shared builder */
  jobClock: JobDeadline | undefined
  redis: Redis
  /** labels for any container a driver starts, so the run's reaper finds it */
  labels: Record<string, string>
  /** B5 — what the driver knows about this build, for CI insights; merged by the step */
  note?(n: Partial<ImageBuildNote>): void
}

/** B5 — one build, as the driver saw it (the step adds duration and cache counts) */
export interface ImageBuildNote {
  /** the driver that actually built — `classic` after a fall back */
  builder: ImageBuilderName
  /** which buildkitd (its pool name); null for classic */
  name: string | null
  /** time spent waiting for a build slot */
  queueMs: number
  /** went to another builder than its usual one, because that one was busy */
  spilled: boolean
  /** why BuildKit was asked for and classic built instead */
  fallback: string | null
}

export type ImageBuildResult =
  | {
      ok: true
      /** the reference the image now carries where `docker-push` will find it */
      imageRef: string
      /** a cache reference `docker-push` should publish after the image, or null */
      cacheToPublish: string | null
      /**
       * B3 — the image as a tarball on the worker, NOT loaded into the Docker
       * daemon; `scan` and `docker-push` read it. null when the image is in
       * the daemon as before.
       */
      archive: ImageArchive | null
    }
  | { ok: false }

export interface ImageBuilder {
  readonly name: ImageBuilderName
  build(req: ImageBuildRequest, io: ImageBuildIO): Promise<ImageBuildResult>
}
