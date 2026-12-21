import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import type { Redis } from 'ioredis'
import { acquireLock, releaseLock, renewLock } from '../../queue/lock.js'
import { currentBuildHost } from './build-host-context.js'

/**
 * Builds that share one Docker daemon, taken in turns.
 *
 * `pipeline-jobs` runs five runs at once per worker, and every worker that
 * shares a `DOCKER_HOST` builds on the same daemon. Two classic-builder builds
 * restoring the same cached layer at once (the same base image + `WORKDIR` in
 * two apps is enough) both create the same `moby-dangling@sha256:…` record in
 * the containerd image store; the loser can end up with a record that names
 * content nobody finished writing, and every later build that reaches that
 * layer fails with "failed to restore cached image … already exists, but failed
 * to resolve" until the host is cleaned. Taking the daemon in turns for the
 * `docker-build` step removes the race; the rest of the job still runs in
 * parallel.
 *
 * Slots, not a mutex: `PIPELINE_DOCKER_BUILD_SLOTS` builds may hold the daemon
 * at once (1 = strictly one at a time, 0 = no lock at all). A crashed worker's
 * slot lapses after `ttlMs`; a live one renews it while the build runs.
 */

export const BUILD_LOCK_TTL_MS = 60_000
const POLL_MS = 2_000
const WAIT_LOG_EVERY_MS = 30_000

/**
 * One key per Docker daemon: the address it is reached at — the current run's
 * build host (docs/PLATFORM_SETTINGS.md P1), else `DOCKER_HOST` — or this
 * machine's own socket when none is set. Hashed — an ssh:// host carries a
 * username and address that have no business in a Redis key listing.
 */
export function buildHostId(dockerHost: string | null | undefined = currentBuildHost().dockerHost, machine = hostname()): string {
  const where = dockerHost?.trim() ? dockerHost.trim() : `local:${machine}`
  return createHash('sha256').update(where).digest('hex').slice(0, 16)
}

export const buildSlotKey = (host: string, slot: number) => `ibrahim:docker-build:${host}:slot:${slot}`

export interface BuildSlot {
  /** which slot was taken; -1 when locking is off or Redis could not be reached */
  slot: number
  release(): Promise<void>
}

export type BuildSlotResult =
  | { acquired: true; held: BuildSlot; waitedMs: number }
  | { acquired: false; reason: 'canceled' | 'timeout'; waitedMs: number }

export interface AcquireBuildSlotOptions {
  redis: Redis
  slots: number
  host?: string
  ttlMs?: number
  pollMs?: number
  /** give up waiting after this long (the job timeout) */
  maxWaitMs: number
  isCanceled: () => Promise<boolean>
  /** called when the slot is busy, then every ~30 s while still waiting */
  onWait?: (waitedMs: number, first: boolean) => void
  /** called when Redis fails and the build goes ahead without a slot */
  onLockError?: (err: Error) => void
}

const NO_SLOT: BuildSlot = { slot: -1, release: async () => {} }

/**
 * Wait for a free build slot on this Docker host. A lock that cannot be taken
 * because Redis is down is not a reason to fail a build: it goes ahead
 * unlocked, which is exactly how it ran before this existed.
 */
export async function acquireBuildSlot(opts: AcquireBuildSlotOptions): Promise<BuildSlotResult> {
  const startedAt = Date.now()
  if (opts.slots <= 0) return { acquired: true, held: NO_SLOT, waitedMs: 0 }
  const host = opts.host ?? buildHostId()
  const ttlMs = opts.ttlMs ?? BUILD_LOCK_TTL_MS
  const pollMs = opts.pollMs ?? POLL_MS
  let lastWaitLog = -Infinity
  let waitLogs = 0

  for (;;) {
    try {
      for (let slot = 0; slot < opts.slots; slot++) {
        const key = buildSlotKey(host, slot)
        const token = await acquireLock(opts.redis, key, ttlMs)
        if (token) return { acquired: true, held: holdSlot(opts.redis, key, slot, token, ttlMs), waitedMs: Date.now() - startedAt }
      }
    } catch (err) {
      opts.onLockError?.(err as Error)
      return { acquired: true, held: NO_SLOT, waitedMs: Date.now() - startedAt }
    }

    const waitedMs = Date.now() - startedAt
    if (waitedMs >= opts.maxWaitMs) return { acquired: false, reason: 'timeout', waitedMs }
    if (await opts.isCanceled().catch(() => false)) return { acquired: false, reason: 'canceled', waitedMs }
    if (waitedMs - lastWaitLog >= WAIT_LOG_EVERY_MS) {
      lastWaitLog = waitedMs
      opts.onWait?.(waitedMs, waitLogs++ === 0)
    }
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

function holdSlot(redis: Redis, key: string, slot: number, token: string, ttlMs: number): BuildSlot {
  const renew = setInterval(
    () => {
      void renewLock(redis, key, token, ttlMs).catch(() => {})
    },
    Math.max(250, Math.floor(ttlMs / 3)),
  )
  renew.unref?.()
  let released = false
  return {
    slot,
    async release() {
      if (released) return
      released = true
      clearInterval(renew)
      await releaseLock(redis, key, token).catch(() => {})
    },
  }
}

/**
 * The daemon's image store holds a record whose content is gone or half
 * written — retrying the same build hits the same record. Seen with the
 * classic builder on the containerd image store, restoring a `cachefrom` layer.
 */
const CORRUPT_LAYER_CACHE_RE =
  /failed to restore cached image|failed to create(?:d)? cache(?:d)? image|already exists, but failed to resolve/i

export function isCorruptLayerCacheError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return CORRUPT_LAYER_CACHE_RE.test(message)
}
