import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import { config } from '../../../config.js'
import { stableStringify } from '../../../lib/cache.js'
import type { PricingRecord } from '../types.js'

/**
 * docs/CCC.md §5 / §23 — the pricing cache. Two copies per query:
 *
 *   fresh  lives CCC_CACHE_TTL_SECONDS; a hit never calls CCC
 *   stale  lives CCC_STALE_TTL_SECONDS; read ONLY when CCC failed, and every
 *          record that comes out of it is marked `freshness: 'stale'`
 *
 * Never silently stale: the caller learns which copy it got. Redis errors fail
 * open — a cache outage means "ask CCC", never "fail the estimate".
 */

export const cacheStats = { hits: 0, misses: 0, staleServed: 0 }

/** keyed on what was SENT to CCC (one product + provider set), not on the narrower question asked of it */
const keyOf = (q: object) =>
  `ccc:v2:${createHash('sha256')
    .update(stableStringify(q))
    .digest('hex')
    .slice(0, 32)}`

interface Stored {
  retrievedAt: string
  records: PricingRecord[]
}

async function read(redis: Redis, key: string): Promise<Stored | null> {
  try {
    const raw = await redis.get(key)
    return raw ? (JSON.parse(raw) as Stored) : null
  } catch {
    return null
  }
}

export interface CachedPricing {
  records: PricingRecord[]
  freshness: 'fresh' | 'stale'
  hit: boolean
  /** set when the stale copy answered: why the live call failed */
  error?: string
}

export async function cachedPricing(
  redis: Redis,
  q: object,
  fetchLive: () => Promise<PricingRecord[]>,
  opts: { ttlSec?: number; staleTtlSec?: number } = {},
): Promise<CachedPricing> {
  const key = keyOf(q)
  const fresh = await read(redis, key)
  if (fresh) {
    cacheStats.hits++
    return { records: fresh.records, freshness: 'fresh', hit: true }
  }
  cacheStats.misses++
  try {
    const records = await fetchLive()
    const stored: Stored = { retrievedAt: new Date().toISOString(), records }
    const body = JSON.stringify(stored)
    await redis
      .multi()
      .set(key, body, 'EX', opts.ttlSec ?? config.CCC_CACHE_TTL_SECONDS)
      .set(`${key}:stale`, body, 'EX', opts.staleTtlSec ?? config.CCC_STALE_TTL_SECONDS)
      .exec()
      .catch(() => undefined)
    return { records, freshness: 'fresh', hit: false }
  } catch (err) {
    const stale = await read(redis, `${key}:stale`)
    if (!stale) throw err
    cacheStats.staleServed++
    return {
      records: stale.records.map((r) => ({
        ...r,
        freshness: 'stale' as const,
      })),
      freshness: 'stale',
      hit: true,
      error: (err as Error).message,
    }
  }
}
