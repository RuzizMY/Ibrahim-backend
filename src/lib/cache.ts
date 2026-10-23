import { createHash, randomUUID } from 'node:crypto'
import type { Redis } from 'ioredis'
import { config } from '../config.js'

/**
 * P1 — shared, Redis-backed query-result cache.
 *
 * Every API replica used to keep its own in-memory Map, so ten people opening one
 * dashboard on three replicas ran each panel's query up to three times, and a
 * restart forgot all of it. `cached()` puts the result in Redis instead:
 *
 *  - JSON serialisation; a result larger than QUERY_CACHE_MAX_BYTES is served but
 *    never stored, so one huge table cannot evict everything else.
 *  - Stampede protection twice over: concurrent callers in THIS process share one
 *    in-flight promise, and across processes the first miss takes a short Redis
 *    lock (SET NX PX) while the others poll briefly for its result.
 *  - Fail-open: any Redis error means "compute it", never "fail the request".
 */

export interface CacheOptions {
  /** results serialising larger than this are not stored (default QUERY_CACHE_MAX_BYTES) */
  maxBytes?: number
  /** how long another process's miss may hold the compute lock */
  lockMs?: number
  /** how long a waiter polls for that result before computing it itself */
  waitMs?: number
}

export interface CachedResult<T> {
  value: T
  hit: boolean
}

const inflight = new Map<string, Promise<CachedResult<unknown>>>()

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function readJson<T>(redis: Redis, key: string): Promise<{ found: true; value: T } | { found: false }> {
  try {
    const raw = await redis.get(key)
    if (raw === null) return { found: false }
    return { found: true, value: JSON.parse(raw) as T }
  } catch {
    return { found: false }
  }
}

/** Like `cached`, but also says whether the value came from the cache. */
export async function cachedWithMeta<T>(
  redis: Redis,
  key: string,
  ttlSec: number,
  fn: () => Promise<T>,
  opts: CacheOptions = {},
): Promise<CachedResult<T>> {
  if (!(ttlSec > 0)) return { value: await fn(), hit: false }

  const shared = inflight.get(key) as Promise<CachedResult<T>> | undefined
  if (shared) return shared.then((r) => ({ value: r.value, hit: true }))

  const work = (async (): Promise<CachedResult<T>> => {
    const first = await readJson<T>(redis, key)
    if (first.found) return { value: first.value, hit: true }

    const lockKey = `${key}:lock`
    const token = randomUUID()
    const lockMs = opts.lockMs ?? 10_000
    let locked = true
    try {
      locked = (await redis.set(lockKey, token, 'PX', lockMs, 'NX')) === 'OK'
    } catch {
      locked = true // Redis is down: nobody else can be coordinating either
    }

    if (!locked) {
      // another process is computing this key — wait briefly for its answer
      const deadline = Date.now() + (opts.waitMs ?? 2_000)
      while (Date.now() < deadline) {
        await sleep(50)
        const again = await readJson<T>(redis, key)
        if (again.found) return { value: again.value, hit: true }
      }
    }

    try {
      const value = await fn()
      try {
        const json = JSON.stringify(value)
        if (json !== undefined && Buffer.byteLength(json) <= (opts.maxBytes ?? config.QUERY_CACHE_MAX_BYTES)) {
          await redis.set(key, json, 'EX', ttlSec)
        }
      } catch {
        /* fail-open: an unserialisable value or a Redis error just means no cache entry */
      }
      return { value, hit: false }
    } finally {
      if (locked) {
        await redis
          .eval(`if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`, 1, lockKey, token)
          .catch(() => {})
      }
    }
  })()

  inflight.set(key, work as Promise<CachedResult<unknown>>)
  try {
    return await work
  } finally {
    inflight.delete(key)
  }
}

/** `fn()`'s result, served from Redis for `ttlSec` seconds. `ttlSec <= 0` disables caching. */
export async function cached<T>(
  redis: Redis,
  key: string,
  ttlSec: number,
  fn: () => Promise<T>,
  opts: CacheOptions = {},
): Promise<T> {
  return (await cachedWithMeta(redis, key, ttlSec, fn, opts)).value
}

/** JSON with object keys sorted at every depth — the same input always hashes the same. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

export interface CacheTimeRange {
  from?: string
  to?: string
}

const isAbsolute = (v: string | undefined): boolean =>
  v !== undefined && v !== '' && !/now/i.test(v) && (/^\d{10,}$/.test(v) || !Number.isNaN(Date.parse(v)))

/**
 * How a time range may be cached:
 *  - `absolute` — both ends are fixed instants: the key IS the range.
 *  - `bucketed` — relative to now (or no range at all): the key also carries the
 *    current TTL-sized time bucket, i.e. "now" is rounded to the bucket and an
 *    answer is at most one TTL old. Rounded ES date math (`now-1h/m`) lands here too.
 */
export function timeRangeBucket(range: CacheTimeRange | undefined, ttlSec: number, nowMs = Date.now()): string {
  if (range && isAbsolute(range.from) && isAbsolute(range.to)) return 'abs'
  return `b${Math.floor(nowMs / 1000 / Math.max(1, ttlSec))}`
}

/** `qc:<workspace>:<sha256(kind, query, range, bucket)>` — tenant-prefixed so a flush can target one workspace. */
export function queryCacheKey(
  workspaceId: string,
  kind: string,
  query: unknown,
  range: CacheTimeRange | undefined,
  ttlSec: number,
  nowMs = Date.now(),
): string {
  const hash = createHash('sha256')
    .update(stableStringify({ kind, query, range: range ?? null, bucket: timeRangeBucket(range, ttlSec, nowMs) }))
    .digest('hex')
  return `qc:${workspaceId}:${hash}`
}
