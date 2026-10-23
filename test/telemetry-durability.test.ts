import type { Job } from 'bullmq'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * P1 telemetry durability: the S3 dead-letter queue, the capped retry backoff, Redis
 * memory shedding and the ingest token → tenant cache with pub/sub revocation.
 *
 * Object storage is mocked (an in-memory map) — the DLQ's contract is the object it
 * writes, not MinIO. The revocation test talks to the LOCAL Redis.
 */

const objects = new Map<string, Buffer>()
let s3Up = true
vi.mock('../src/lib/storage.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/storage.js')>()),
  s3Configured: () => s3Up,
  putObject: vi.fn(async (key: string, body: Buffer) => {
    objects.set(key, body)
  }),
  getObjectBuffer: vi.fn(async (key: string) => objects.get(key) ?? null),
  deleteObject: vi.fn(async (key: string) => {
    objects.delete(key)
  }),
}))

const bulkWrite = vi.fn()
vi.mock('../src/modules/telemetry/store.js', async (orig) => ({
  ...(await orig<typeof import('../src/modules/telemetry/store.js')>()),
  bulkWrite: (...args: unknown[]) => bulkWrite(...args),
  recordIngestMetrics: () => {},
}))
vi.mock('../src/modules/telemetry/discovery.js', async (orig) => ({
  ...(await orig<typeof import('../src/modules/telemetry/discovery.js')>()),
  recordDiscovery: () => {},
}))

const { config } = await import('../src/config.js')
const { decodeDlq, dlqKey, encodeDlq, replayDlqObject, replayedKey, writeDlq } = await import(
  '../src/modules/telemetry/dlq.js'
)
const { memoryVerdict, parseRedisMemory, processTelemetryIngest, telemetryBackoffDelay, telemetryBackoffStrategy, TELEMETRY_BACKOFF_TYPE } =
  await import('../src/modules/telemetry/queue.js')
const {
  closeTokenCache,
  ensureTokenRevocationSubscriber,
  IngestTokenCache,
  ingestTokenCache,
  parseRevocation,
  publishTokenRevocation,
} = await import('../src/modules/telemetry/token-cache.js')
const { createRedis } = await import('../src/redis.js')
const { INGEST_TOKEN_REVOKE_CHANNEL } = await import('../src/modules/telemetry/token-cache.js')

beforeEach(() => {
  objects.clear()
  s3Up = true
  bulkWrite.mockReset()
})

afterAll(async () => {
  await closeTokenCache()
})

// ---- DLQ --------------------------------------------------------------------------------

const header = (over: Record<string, unknown> = {}) => ({
  version: 1 as const,
  kind: 'final' as const,
  signal: 'metrics' as const,
  workspaceId: 'ws-1',
  jobId: '17',
  attemptsMade: 200,
  failedAt: '2026-10-23T01:02:03.000Z',
  error: 'connect ECONNREFUSED',
  count: 2,
  ...over,
})

describe('telemetry DLQ', () => {
  it('lays objects out by signal / day / workspace and round-trips gzipped NDJSON', () => {
    const h = header({ workspaceId: 'ws/../x', stream: 'ibrahim-logs-7d', signal: 'logs' })
    expect(dlqKey(h)).toBe(`${config.TELEMETRY_DLQ_PREFIX}/logs/2026-10-23/ws_.._x/17-${Date.parse(h.failedAt)}.ndjson.gz`)
    expect(dlqKey({ ...h, kind: 'rejected' })).toMatch(/-rejected\.ndjson\.gz$/)
    const docs = [{ a: 1 }, { b: 'two' }]
    const out = decodeDlq(encodeDlq({ header: h, docs }))
    expect(out.header).toEqual(h)
    expect(out.docs).toEqual(docs)
  })

  it('writes to object storage and returns the key', async () => {
    const key = await writeDlq({ header: header(), docs: [{ a: 1 }, { a: 2 }] })
    expect(key).toBeTruthy()
    expect(decodeDlq(objects.get(key!)!).docs).toHaveLength(2)
  })

  it('never throws: S3 unset or failing is logged and returns null', async () => {
    s3Up = false
    expect(await writeDlq({ header: header(), docs: [{ a: 1 }] })).toBeNull()
    s3Up = true
    const storage = await import('../src/lib/storage.js')
    vi.mocked(storage.putObject).mockRejectedValueOnce(new Error('minio down'))
    expect(await writeDlq({ header: header(), docs: [{ a: 1 }] })).toBeNull()
  })

  it('replay re-enqueues with the original tenant/stream, then moves the object', async () => {
    const key = (await writeDlq({ header: header({ signal: 'logs', stream: 'ibrahim-logs-30d' }), docs: [{ m: 1 }] }))!
    const enqueue = vi.fn(async () => 1)
    const dry = await replayDlqObject(key, enqueue, { dryRun: true })
    expect(dry.docs).toBe(1)
    expect(enqueue).not.toHaveBeenCalled()

    await replayDlqObject(key, enqueue)
    expect(enqueue).toHaveBeenCalledWith('ws-1', 'logs', [{ m: 1 }], 'ibrahim-logs-30d')
    expect(objects.has(key)).toBe(false)
    expect(objects.has(replayedKey(key))).toBe(true)
  })

  it('replay keeps the object when the enqueue fails', async () => {
    const key = (await writeDlq({ header: header(), docs: [{ m: 1 }] }))!
    await expect(replayDlqObject(key, async () => Promise.reject(new Error('redis down')))).rejects.toThrow('redis down')
    expect(objects.has(key)).toBe(true)
  })
})

// ---- worker → DLQ -----------------------------------------------------------------------

const fakeJob = (attemptsMade: number, attempts = 3) =>
  ({
    id: '99',
    attemptsMade,
    opts: { attempts },
    data: {
      meta: { workspaceId: 'ws-9', enqueuedAt: '2026-10-23T00:00:00.000Z' },
      signal: 'metrics',
      docs: [{ metric: 'a', value: 1 }, { metric: 'b', value: 2 }],
    },
  }) as unknown as Job<never>

describe('processTelemetryIngest dead-lettering', () => {
  it('does not dead-letter a failure that will be retried', async () => {
    bulkWrite.mockRejectedValue(new Error('es down'))
    await expect(processTelemetryIngest(fakeJob(0))).rejects.toThrow('es down')
    expect(objects.size).toBe(0)
  })

  it('dead-letters the whole batch on the final attempt, and still fails the job', async () => {
    bulkWrite.mockRejectedValue(new Error('es down'))
    await expect(processTelemetryIngest(fakeJob(2))).rejects.toThrow('es down')
    expect(objects.size).toBe(1)
    const { header: h, docs } = decodeDlq([...objects.values()][0]!)
    expect(h).toMatchObject({ kind: 'final', workspaceId: 'ws-9', signal: 'metrics', jobId: '99', error: 'es down', count: 2 })
    expect(docs).toHaveLength(2)
  })

  it('dead-letters only the per-document rejects of a successful bulk call', async () => {
    bulkWrite.mockResolvedValue({
      indexed: 1,
      failed: 1,
      firstError: 'mapper_parsing_exception: bad',
      rejected: [{ doc: { metric: 'b', value: 2 }, error: 'mapper_parsing_exception: bad' }],
    })
    await expect(processTelemetryIngest(fakeJob(0))).resolves.toEqual({ indexed: 1, failed: 1 })
    const [key] = [...objects.keys()]
    expect(key).toMatch(/-rejected\.ndjson\.gz$/)
    const { header: h, docs } = decodeDlq(objects.get(key!)!)
    expect(h.errors).toEqual(['mapper_parsing_exception: bad'])
    expect(docs).toEqual([{ metric: 'b', value: 2 }])
  })
})

// ---- backoff + memory -------------------------------------------------------------------

describe('capped exponential backoff', () => {
  it('doubles from the base and stops at the cap, with 80–100% jitter', () => {
    expect(telemetryBackoffDelay(1, 2_000, 60_000, 1)).toBe(2_000)
    expect(telemetryBackoffDelay(4, 2_000, 60_000, 1)).toBe(16_000)
    expect(telemetryBackoffDelay(50, 2_000, 60_000, 1)).toBe(60_000)
    expect(telemetryBackoffDelay(50, 2_000, 60_000, 0)).toBe(48_000)
  })

  it('reads base and cap off the job (so Go-produced jobs carry their own)', () => {
    const d = telemetryBackoffStrategy(30, TELEMETRY_BACKOFF_TYPE, undefined, {
      opts: { backoff: { type: TELEMETRY_BACKOFF_TYPE, delay: 1_000, maxDelay: 5_000 } },
    })
    expect(d).toBeGreaterThanOrEqual(4_000)
    expect(d).toBeLessThanOrEqual(5_000)
  })
})

describe('Redis memory shedding', () => {
  it('parses INFO memory', () => {
    expect(parseRedisMemory('# Memory\r\nused_memory:900\r\nused_memory_human:900B\r\nmaxmemory:1000\r\n')).toEqual({
      used: 900,
      max: 1000,
    })
  })

  it('sheds past ratio × maxmemory, or the absolute ceiling when maxmemory is 0', () => {
    const ratio = config.TELEMETRY_REDIS_MEMORY_SHED_RATIO
    expect(memoryVerdict(Math.ceil(1000 * ratio), 1000).over).toBe(true)
    expect(memoryVerdict(Math.floor(1000 * ratio) - 1, 1000).over).toBe(false)
    // no maxmemory and no absolute ceiling configured: never sheds on memory
    if (config.TELEMETRY_REDIS_MAX_BYTES === 0) expect(memoryVerdict(10 ** 12, 0).over).toBe(false)
  })
})

// ---- token cache ------------------------------------------------------------------------

const tenant = (workspaceId: string, nodeId: string | null = null) => ({
  workspaceId,
  nodeId,
  expiresAt: null,
  ingestScope: true,
})

describe('ingest token cache', () => {
  it('caches hits for the TTL and misses only for the negative TTL', () => {
    let now = 0
    const c = new IngestTokenCache({ ttlMs: 30_000, negativeTtlMs: 5_000, max: 10, now: () => now })
    c.set('h1', tenant('w1'))
    c.set('h2', null)
    expect(c.get('h1')).toEqual(tenant('w1'))
    expect(c.get('h2')).toBeNull()
    now = 6_000
    expect(c.get('h2')).toBeUndefined()
    expect(c.get('h1')).toEqual(tenant('w1'))
    now = 31_000
    expect(c.get('h1')).toBeUndefined()
  })

  it('is an LRU bounded by max', () => {
    const c = new IngestTokenCache({ ttlMs: 30_000, negativeTtlMs: 5_000, max: 2 })
    c.set('a', tenant('w'))
    c.set('b', tenant('w'))
    c.get('a')
    c.set('c', tenant('w'))
    expect(c.get('b')).toBeUndefined()
    expect(c.get('a')).toBeDefined()
    expect(c.size).toBe(2)
  })

  it('evicts by hash, node and workspace', () => {
    const c = new IngestTokenCache({ ttlMs: 30_000, negativeTtlMs: 5_000, max: 10 })
    c.set('a', tenant('w1', 'n1'))
    c.set('b', tenant('w1'))
    c.set('c', tenant('w2'))
    expect(c.evict({ nodeId: 'n1' })).toBe(1)
    expect(c.evict({ hash: 'c' })).toBe(1)
    expect(c.evict({ workspaceId: 'w1' })).toBe(1)
    expect(c.size).toBe(0)
  })

  it('parses revocation messages defensively', () => {
    expect(parseRevocation('{"hash":"x"}')).toEqual({ hash: 'x' })
    expect(parseRevocation('{"nodeId":""}')).toBeNull()
    expect(parseRevocation('not json')).toBeNull()
  })

  it('a revocation published by another process evicts here (local Redis)', async () => {
    ensureTokenRevocationSubscriber()
    // wait for the subscription to be live (the subscriber clears on ready)
    const probe = createRedis('test-probe')
    try {
      for (let i = 0; i < 50; i++) {
        const [, n] = (await probe.pubsub('NUMSUB', INGEST_TOKEN_REVOKE_CHANNEL)) as [string, number]
        if (Number(n) > 0) break
        await new Promise((r) => setTimeout(r, 50))
      }
      ingestTokenCache.set('hash-remote', tenant('w-remote'))
      // a raw publish, as the Go ingest or another Node process would send it
      await probe.publish(INGEST_TOKEN_REVOKE_CHANNEL, JSON.stringify({ hash: 'hash-remote' }))
      for (let i = 0; i < 50 && ingestTokenCache.get('hash-remote') !== undefined; i++) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(ingestTokenCache.get('hash-remote')).toBeUndefined()

      // and our own publish evicts locally at once
      ingestTokenCache.set('hash-local', tenant('w-local', 'n-local'))
      await publishTokenRevocation({ nodeId: 'n-local' })
      expect(ingestTokenCache.get('hash-local')).toBeUndefined()
    } finally {
      probe.disconnect()
    }
  })
})
