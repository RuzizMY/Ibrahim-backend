import { afterAll, describe, expect, it } from 'vitest'
import type { Redis } from 'ioredis'
import { cached, cachedWithMeta, queryCacheKey, stableStringify, timeRangeBucket } from '../src/lib/cache.js'
import { newId } from '../src/lib/ids.js'
import { createRedis } from '../src/redis.js'

/** P1 — shared Redis query-result cache. */

const redis = createRedis('test-query-cache')
const prefix = `qc-test:${newId()}`
let n = 0
const key = () => `${prefix}:${++n}`

afterAll(async () => {
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length > 0) await redis.del(...keys)
  redis.disconnect()
})

describe('cached()', () => {
  it('computes once, then serves from Redis', async () => {
    const k = key()
    let calls = 0
    const fn = async () => ({ rows: [{ a: ++calls }] })
    expect(await cachedWithMeta(redis, k, 30, fn)).toEqual({ value: { rows: [{ a: 1 }] }, hit: false })
    expect(await cachedWithMeta(redis, k, 30, fn)).toEqual({ value: { rows: [{ a: 1 }] }, hit: true })
    expect(calls).toBe(1)
    expect(await redis.ttl(k)).toBeGreaterThan(0)
  })

  it('ttl 0 disables caching', async () => {
    const k = key()
    let calls = 0
    await cached(redis, k, 0, async () => ++calls)
    await cached(redis, k, 0, async () => ++calls)
    expect(calls).toBe(2)
    expect(await redis.exists(k)).toBe(0)
  })

  it('single-flights concurrent misses in one process', async () => {
    const k = key()
    let calls = 0
    const fn = async () => {
      calls++
      await new Promise((r) => setTimeout(r, 50))
      return 'v'
    }
    const results = await Promise.all(Array.from({ length: 10 }, () => cached(redis, k, 30, fn)))
    expect(results.every((r) => r === 'v')).toBe(true)
    expect(calls).toBe(1)
  })

  it('a second process waits on the lock holder instead of stampeding', async () => {
    const k = key()
    // simulate another process holding the compute lock, then publishing its result
    await redis.set(`${k}:lock`, 'other', 'PX', 5000)
    setTimeout(() => void redis.set(k, JSON.stringify('from-other'), 'EX', 30), 100)
    let calls = 0
    const res = await cachedWithMeta(redis, k, 30, async () => {
      calls++
      return 'mine'
    })
    expect(res).toEqual({ value: 'from-other', hit: true })
    expect(calls).toBe(0)
  })

  it('does not store entries over the size cap', async () => {
    const k = key()
    const big = 'x'.repeat(5000)
    expect(await cached(redis, k, 30, async () => big, { maxBytes: 1024 })).toBe(big)
    expect(await redis.exists(k)).toBe(0)
  })

  it('fails open when Redis is unavailable', async () => {
    const broken = {
      get: async () => {
        throw new Error('down')
      },
      set: async () => {
        throw new Error('down')
      },
      eval: async () => {
        throw new Error('down')
      },
    } as unknown as Redis
    expect(await cached(broken, key(), 30, async () => 42)).toBe(42)
  })

  it('propagates the computation error and caches nothing', async () => {
    const k = key()
    await expect(cached(redis, k, 30, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(await redis.exists(k)).toBe(0)
    expect(await redis.exists(`${k}:lock`)).toBe(0)
  })
})

describe('query cache keys', () => {
  it('stableStringify ignores key order', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(
      stableStringify({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }),
    )
  })

  it('absolute ranges key by the range; relative ones by the TTL bucket', () => {
    const abs = { field: '@timestamp', from: '2026-10-01T00:00:00Z', to: '2026-10-02T00:00:00Z' }
    expect(timeRangeBucket(abs, 30)).toBe('abs')
    expect(timeRangeBucket({ from: 'now-1h' }, 30, 60_000)).toBe('b2')
    expect(timeRangeBucket({ from: 'now-1h/m', to: 'now/m' }, 30, 89_000)).toBe('b2')
    expect(timeRangeBucket(undefined, 30, 90_000)).toBe('b3')

    const k1 = queryCacheKey('ws', 'q', { sql: 'select 1' }, abs, 30, 0)
    const k2 = queryCacheKey('ws', 'q', { sql: 'select 1' }, abs, 30, 10_000_000)
    expect(k1).toBe(k2)
    const r1 = queryCacheKey('ws', 'q', { sql: 'select 1' }, { from: 'now-1h' }, 30, 0)
    const r2 = queryCacheKey('ws', 'q', { sql: 'select 1' }, { from: 'now-1h' }, 30, 31_000)
    expect(r1).not.toBe(r2)
    expect(queryCacheKey('ws-a', 'q', 1, abs, 30)).not.toBe(queryCacheKey('ws-b', 'q', 1, abs, 30))
    expect(k1.startsWith('qc:ws:')).toBe(true)
  })
})
