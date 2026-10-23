import { randomBytes } from 'node:crypto'
import type { Redis } from 'ioredis'
import { createRedis } from '../redis.js'

/**
 * Owner-checked Redis locks (IMPROVEMENT.md P1 "Scheduler lock races").
 *
 * A plain `GET` then `PEXPIRE` / `DEL` is a race: between the two calls the lock can
 * expire and be taken by another node, and the second call then extends or deletes
 * SOMEONE ELSE's lock. Both checks below run as one Lua script, so the compare and
 * the write are atomic on the Redis side.
 */

/** KEYS[1] = lock, ARGV[1] = owner token, ARGV[2] = ttl ms → 1 when still ours and extended */
export const RENEW_IF_OWNER_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`

/** KEYS[1] = lock, ARGV[1] = owner token → 1 when it was ours and is now gone */
export const RELEASE_IF_OWNER_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`

/** Extend `key` by `ttlMs` only while `token` still owns it. */
export async function renewLock(redis: Redis, key: string, token: string, ttlMs: number): Promise<boolean> {
  return (await redis.eval(RENEW_IF_OWNER_LUA, 1, key, token, String(ttlMs))) === 1
}

/** Delete `key` only while `token` still owns it — never another node's lock. */
export async function releaseLock(redis: Redis, key: string, token: string): Promise<boolean> {
  return (await redis.eval(RELEASE_IF_OWNER_LUA, 1, key, token)) === 1
}

/** SET NX PX — the token to renew/release with, or null when someone else holds it. */
export async function acquireLock(redis: Redis, key: string, ttlMs: number): Promise<string | null> {
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`
  const ok = await redis.set(key, token, 'PX', ttlMs, 'NX')
  return ok ? token : null
}

export type LockedResult<T> = { acquired: true; value: T } | { acquired: false }

/**
 * Run `fn` only if this node can take `key`; otherwise skip (another replica is already
 * doing it). The lock is renewed every `ttlMs / 3` while `fn` runs, so a long walk keeps
 * it, and a crashed node's lock still lapses after `ttlMs`. Release is owner-checked.
 *
 * Meant for fleet walks (sweeps / ticks): skipping is the right answer when another node
 * holds the lock, because the next tick will run again.
 */
export async function withRedisLock<T>(
  redis: Redis,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<LockedResult<T>> {
  const token = await acquireLock(redis, key, ttlMs)
  if (!token) return { acquired: false }
  const renew = setInterval(
    () => {
      void renewLock(redis, key, token, ttlMs).catch(() => {})
    },
    Math.max(250, Math.floor(ttlMs / 3)),
  )
  renew.unref?.()
  try {
    return { acquired: true, value: await fn() }
  } finally {
    clearInterval(renew)
    await releaseLock(redis, key, token).catch(() => {})
  }
}

/** Key namespace for per-sweep locks. */
export const sweepLockKey = (name: string) => `ibrahim:sweep-lock:${name}`

// ---- per-sweep locks for fleet-walk processors ---------------------------------------

let sweepRedis: Redis | null = null
const SWEEP_LOCK_TTL_MS = 60_000

/**
 * Wrap a fleet-walk processor (sweep / tick) so only one replica runs it at a time
 * (IMPROVEMENT.md P1 "Sweeps can overlap across replicas"). `concurrency: 1` only
 * serialises within ONE worker process; two replicas each pull a tick. When the lock is
 * held elsewhere the job completes as `{ skipped: 'locked' }` — the next tick runs again.
 * The lock is renewed while the walk runs and lapses ~60 s after a crash.
 */
export function lockedSweep<A extends unknown[], R>(
  name: string | ((...args: A) => string),
  fn: (...args: A) => Promise<R>,
  ttlMs = SWEEP_LOCK_TTL_MS,
): (...args: A) => Promise<R | { skipped: 'locked'; lock: string }> {
  return async (...args: A) => {
    const lock = typeof name === 'function' ? name(...args) : name
    sweepRedis ??= createRedis('sweep-locks')
    const res = await withRedisLock(sweepRedis, sweepLockKey(lock), ttlMs, () => fn(...args))
    return res.acquired ? res.value : { skipped: 'locked' as const, lock }
  }
}

export function closeSweepLocks(): void {
  sweepRedis?.disconnect()
  sweepRedis = null
}
