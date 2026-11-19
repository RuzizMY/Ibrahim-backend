import { randomUUID } from 'node:crypto'
import type { Redis } from 'ioredis'
import { afterAll, describe, expect, it } from 'vitest'
import {
  acquireBuildSlot,
  buildHostId,
  buildSlotKey,
  isCorruptLayerCacheError,
} from '../src/modules/pipelines/buildlock.js'
import { createRedis } from '../src/redis.js'

const redis = createRedis('test-pipelines-buildlock')
const host = () => `test-${randomUUID()}`
const never = async () => false

afterAll(() => {
  redis.disconnect()
})

describe('corrupt layer cache detection', () => {
  it('recognises the containerd image-store failure', () => {
    const msg =
      'failed to restore cached image from "sha256:2cf0" to sha256:dfee: failed to create cache image: failed to created cached image: creating image moby-dangling@sha256:9873 failed because it already exists, but failed to resolve'
    expect(isCorruptLayerCacheError(new Error(msg))).toBe(true)
    expect(isCorruptLayerCacheError(msg)).toBe(true)
  })

  it('leaves ordinary build failures alone', () => {
    expect(isCorruptLayerCacheError(new Error("The command '/bin/sh -c npm ci' returned a non-zero code: 1"))).toBe(false)
    expect(isCorruptLayerCacheError(new Error('no space left on device'))).toBe(false)
    expect(isCorruptLayerCacheError(undefined)).toBe(false)
  })
})

describe('build host id', () => {
  it('is stable per DOCKER_HOST and never contains it', () => {
    const a = buildHostId('ssh://deploy@10.0.0.5', 'worker-1')
    expect(a).toBe(buildHostId('ssh://deploy@10.0.0.5', 'worker-2'))
    expect(a).not.toContain('10.0.0.5')
    expect(a).not.toBe(buildHostId('ssh://deploy@10.0.0.6', 'worker-1'))
  })

  it('falls back to the machine for a local socket', () => {
    expect(buildHostId(undefined, 'worker-1')).not.toBe(buildHostId(undefined, 'worker-2'))
    expect(buildHostId('', 'worker-1')).toBe(buildHostId(undefined, 'worker-1'))
  })
})

describe('build slots (requires local redis)', () => {
  it('lets one build hold the host and the next wait for it', async () => {
    const h = host()
    const first = await acquireBuildSlot({ redis, slots: 1, host: h, maxWaitMs: 5_000, isCanceled: never })
    expect(first.acquired).toBe(true)
    if (!first.acquired) return
    expect(first.held.slot).toBe(0)

    const waits: boolean[] = []
    const second = acquireBuildSlot({
      redis,
      slots: 1,
      host: h,
      pollMs: 50,
      maxWaitMs: 5_000,
      isCanceled: never,
      onWait: (_ms, firstWait) => waits.push(firstWait),
    })
    await new Promise((r) => setTimeout(r, 200))
    await first.held.release()
    const got = await second
    expect(got.acquired).toBe(true)
    expect(waits[0]).toBe(true)
    if (got.acquired) {
      expect(got.waitedMs).toBeGreaterThanOrEqual(150)
      await got.held.release()
    }
    expect(await redis.exists(buildSlotKey(h, 0))).toBe(0)
  })

  it('gives each of N slots to a different build', async () => {
    const h = host()
    const a = await acquireBuildSlot({ redis, slots: 2, host: h, maxWaitMs: 1_000, isCanceled: never })
    const b = await acquireBuildSlot({ redis, slots: 2, host: h, maxWaitMs: 1_000, isCanceled: never })
    const c = await acquireBuildSlot({ redis, slots: 2, host: h, pollMs: 50, maxWaitMs: 200, isCanceled: never })
    expect(a.acquired && b.acquired).toBe(true)
    if (a.acquired && b.acquired) expect(new Set([a.held.slot, b.held.slot])).toEqual(new Set([0, 1]))
    expect(c).toMatchObject({ acquired: false, reason: 'timeout' })
    if (a.acquired) await a.held.release()
    if (b.acquired) await b.held.release()
  })

  it('stops waiting when the run is canceled', async () => {
    const h = host()
    const held = await acquireBuildSlot({ redis, slots: 1, host: h, maxWaitMs: 1_000, isCanceled: never })
    const out = await acquireBuildSlot({
      redis,
      slots: 1,
      host: h,
      pollMs: 50,
      maxWaitMs: 5_000,
      isCanceled: async () => true,
    })
    expect(out).toMatchObject({ acquired: false, reason: 'canceled' })
    if (held.acquired) await held.held.release()
  })

  it('renews a held slot so a long build keeps it', async () => {
    const h = host()
    const held = await acquireBuildSlot({ redis, slots: 1, host: h, ttlMs: 900, maxWaitMs: 1_000, isCanceled: never })
    await new Promise((r) => setTimeout(r, 1_500))
    expect(await redis.exists(buildSlotKey(h, 0))).toBe(1)
    if (held.acquired) await held.held.release()
  })

  it('builds unlocked when slots are 0 or Redis fails', async () => {
    const off = await acquireBuildSlot({ redis, slots: 0, maxWaitMs: 1_000, isCanceled: never })
    expect(off).toMatchObject({ acquired: true, held: { slot: -1 } })

    const broken = { set: async () => Promise.reject(new Error('ECONNREFUSED')) } as unknown as Redis
    const errors: string[] = []
    const out = await acquireBuildSlot({
      redis: broken,
      slots: 1,
      host: host(),
      maxWaitMs: 1_000,
      isCanceled: never,
      onLockError: (err) => errors.push(err.message),
    })
    expect(out).toMatchObject({ acquired: true, held: { slot: -1 } })
    expect(errors).toEqual(['ECONNREFUSED'])
  })
})
