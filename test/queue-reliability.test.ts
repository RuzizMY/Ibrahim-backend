import { randomUUID } from 'node:crypto'
import type { Job } from 'bullmq'
import { pino } from 'pino'
import { afterAll, describe, expect, it } from 'vitest'
import { evaluateFailedCounts } from '../src/queue/failed-monitor.js'
import { closeQueues, createWorker, getQueue } from '../src/queue/index.js'
import { acquireLock, closeSweepLocks, lockedSweep, releaseLock, renewLock, sweepLockKey, withRedisLock } from '../src/queue/lock.js'
import { policyJobOptions } from '../src/queue/policies.js'
import { startSchedulerLeader } from '../src/queue/scheduler.js'
import { ProcessorTimeoutError, withProcessorTimeout } from '../src/queue/timeout.js'
import { createRedis } from '../src/redis.js'

const redis = createRedis('test-queue-reliability')
const log = pino({ level: 'silent' })
const key = () => `ibrahim:test:lock:${randomUUID()}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

afterAll(async () => {
  closeSweepLocks()
  await closeQueues()
  redis.disconnect()
})

describe('owner-checked redis lock (requires local redis)', () => {
  it('renew and release only act for the owner', async () => {
    const k = key()
    const token = await acquireLock(redis, k, 5_000)
    expect(token).toBeTruthy()
    expect(await acquireLock(redis, k, 5_000)).toBeNull()

    expect(await renewLock(redis, k, 'not-the-owner', 60_000)).toBe(false)
    expect(await redis.pttl(k)).toBeLessThanOrEqual(5_000)
    expect(await renewLock(redis, k, token!, 60_000)).toBe(true)
    expect(await redis.pttl(k)).toBeGreaterThan(5_000)

    expect(await releaseLock(redis, k, 'not-the-owner')).toBe(false)
    expect(await redis.get(k)).toBe(token)
    expect(await releaseLock(redis, k, token!)).toBe(true)
    expect(await redis.exists(k)).toBe(0)
  })

  it('withRedisLock skips while held elsewhere and releases after', async () => {
    const k = key()
    let inner: Awaited<ReturnType<typeof withRedisLock<string>>> | null = null
    const outer = await withRedisLock(redis, k, 5_000, async () => {
      inner = await withRedisLock(redis, k, 5_000, async () => 'second')
      return 'first'
    })
    expect(outer).toEqual({ acquired: true, value: 'first' })
    expect(inner).toEqual({ acquired: false })
    expect(await redis.exists(k)).toBe(0)
  })

  it('withRedisLock renews while a walk outlives the ttl, and releases on throw', async () => {
    const k = key()
    const res = await withRedisLock(redis, k, 600, async () => {
      await sleep(1_500)
      // still ours: renewal kept it alive past 2.5x the ttl
      return redis.exists(k)
    })
    expect(res).toEqual({ acquired: true, value: 1 })
    await expect(
      withRedisLock(redis, k, 5_000, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await redis.exists(k)).toBe(0)
  })

  it('lockedSweep reports a skipped tick', async () => {
    const name = `test-${randomUUID()}`
    await redis.set(sweepLockKey(name), 'someone-else', 'PX', 5_000)
    const run = lockedSweep(name, async () => 'ran')
    expect(await run()).toEqual({ skipped: 'locked', lock: name })
    await redis.del(sweepLockKey(name))
    expect(await run()).toBe('ran')
  })
})

describe('scheduler leader lock (requires local redis)', () => {
  it('stop() releases its own lock', async () => {
    const k = key()
    let led = 0
    const s = startSchedulerLeader(redis, log, async () => void led++, { lockKey: k })
    await sleep(200)
    expect(led).toBe(1)
    expect(s.isLeader()).toBe(true)
    await s.stop()
    expect(await redis.exists(k)).toBe(0)
  })

  it('a stolen lock is neither renewed nor deleted by the old leader', async () => {
    const k = key()
    const s = startSchedulerLeader(redis, log, async () => {}, { lockKey: k })
    await sleep(200)
    expect(s.isLeader()).toBe(true)
    // simulate expiry + another node taking over between renewals
    await redis.set(k, 'other-node', 'PX', 10_000)
    await sleep(5_500) // one renew tick (5 s)
    expect(s.isLeader()).toBe(false)
    expect(await redis.get(k)).toBe('other-node')
    expect(await redis.pttl(k)).toBeLessThanOrEqual(5_000) // not extended to 15 s
    await s.stop()
    expect(await redis.get(k)).toBe('other-node')
    await redis.del(k)
  }, 15_000)

  it('stop() after losing the lock does not delete the new owner', async () => {
    const k = key()
    const s = startSchedulerLeader(redis, log, async () => {}, { lockKey: k })
    await sleep(200)
    await redis.set(k, 'other-node', 'PX', 5_000)
    await s.stop() // still believes it leads — compare-and-del must refuse
    expect(await redis.get(k)).toBe('other-node')
    await redis.del(k)
  })
})

describe('processor timeout wrapper', () => {
  const fakeJob = { id: 'j1', name: 'x', data: {} } as unknown as Job

  it('rejects with ProcessorTimeoutError, aborts the signal, calls onTimeout', async () => {
    let seen: AbortSignal | undefined
    let hooked: ProcessorTimeoutError | null = null
    const p = withProcessorTimeout(
      'system-test',
      async (_job, _token, signal) => {
        seen = signal
        await sleep(1_000)
        return 'late'
      },
      100,
      (err) => {
        hooked = err
      },
    )
    await expect(p(fakeJob)).rejects.toBeInstanceOf(ProcessorTimeoutError)
    expect(seen?.aborted).toBe(true)
    expect(hooked).toBeInstanceOf(ProcessorTimeoutError)
  })

  it('passes results and errors through, and 0 disables it', async () => {
    const ok = withProcessorTimeout('system-test', async () => 'done', 1_000)
    await expect(ok(fakeJob)).resolves.toBe('done')
    const bad = withProcessorTimeout('system-test', async () => {
      throw new Error('own error')
    }, 1_000)
    await expect(bad(fakeJob)).rejects.toThrow('own error')
    const raw = async () => 'x'
    expect(withProcessorTimeout('system-test', raw, 0)).toBe(raw)
  })

  it('createWorker fails a job that exceeds its timeout', async () => {
    const queue = getQueue('system-test')
    const worker = createWorker(
      'system-test',
      async () => {
        await sleep(2_000)
        return 'late'
      },
      { timeoutMs: 150 },
    )
    // the queue is shared with other tests: only our own job's failure counts
    const jobId = `timeout-${randomUUID()}`
    const failed = new Promise<Error>((resolve) =>
      worker.on('failed', (job, err) => {
        if (job?.id === jobId) resolve(err)
      }),
    )
    await queue.add(
      't',
      { meta: { workspaceId: 'test-ws', enqueuedAt: new Date().toISOString() }, echo: 'slow' },
      { attempts: 1, jobId },
    )
    const err = await failed
    expect(err.name).toBe('ProcessorTimeoutError')
    await worker.close()
  }, 15_000)
})

describe('queue policies', () => {
  it('applies attempts + backoff as queue defaults', () => {
    expect(policyJobOptions('notifications')).toEqual({ attempts: 3, backoff: { type: 'exponential', delay: 5_000 } })
    expect(policyJobOptions('deployments')).toEqual({ attempts: 1 })
    expect(getQueue('notifications').defaultJobOptions).toMatchObject({
      attempts: 3,
      removeOnComplete: { age: 3600, count: 1_000 },
    })
  })

  it('failed-set evaluation flags crossings and growth only', () => {
    const f = evaluateFailedCounts(
      { deployments: 60, notifications: 80, 'health-checks': 10, 'pipeline-jobs': 70 },
      { deployments: 40, notifications: 70, 'health-checks': 0, 'pipeline-jobs': 70 },
      50,
    )
    expect(f).toEqual([
      { queue: 'deployments', failed: 60, previous: 40, reason: 'threshold' },
      { queue: 'notifications', failed: 80, previous: 70, reason: 'growth' },
    ])
  })
})
