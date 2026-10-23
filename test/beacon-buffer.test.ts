import { afterAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { analyticsEvents } from '../src/db/schema/pipelines.js'
import { newId } from '../src/lib/ids.js'
import {
  BEACON_PROCESSING_KEY,
  bufferPageview,
  drainPageviews,
  newPageview,
} from '../src/modules/pipelines/beacon-buffer.js'
import { createRedis } from '../src/redis.js'

/** P1 — analytics beacon buffered in Redis, drained in multi-row INSERTs. */

const redis = createRedis('test-beacon-buffer')
const ws = newId()
const projectId = newId()
const view = (path: string) => newPageview({ workspaceId: ws, projectId, visitorId: 'v', path })
const rowsFor = () => db.select().from(analyticsEvents).where(eq(analyticsEvents.workspaceId, ws))

afterAll(async () => {
  await db.delete(analyticsEvents).where(eq(analyticsEvents.workspaceId, ws))
  redis.disconnect()
  await closeDb()
})

describe('beacon buffer', () => {
  it('buffers without touching Postgres, then a drain lands every row in batches', async () => {
    for (let i = 0; i < 25; i++) expect(await bufferPageview(redis, view(`/p${i}`))).toBe('buffered')
    expect(await rowsFor()).toHaveLength(0)

    const report = await drainPageviews(redis, { batchSize: 10 })
    expect(report.batches).toBeGreaterThanOrEqual(3)
    expect(await rowsFor()).toHaveLength(25)
  })

  it('a batch left in processing by a crashed drain is replayed exactly once', async () => {
    const row = view('/crashed')
    // what a drain that died between taking the batch and the INSERT leaves behind
    await redis.rpush(BEACON_PROCESSING_KEY, JSON.stringify(row))
    await drainPageviews(redis)
    // ...and again, as if it died AFTER the insert but before confirming
    await redis.rpush(BEACON_PROCESSING_KEY, JSON.stringify(row))
    await drainPageviews(redis)
    const rows = (await rowsFor()).filter((r) => r.path === '/crashed')
    expect(rows).toHaveLength(1)
    expect(await redis.llen(BEACON_PROCESSING_KEY)).toBe(0)
  })

  it('drops and counts past the cap instead of growing Redis', async () => {
    const cap = config.ANALYTICS_BEACON_BUFFER_MAX
    config.ANALYTICS_BEACON_BUFFER_MAX = 0
    try {
      expect(await bufferPageview(redis, view('/over'))).toBe('dropped')
      expect(await bufferPageview(redis, view('/over'))).toBe('dropped')
    } finally {
      config.ANALYTICS_BEACON_BUFFER_MAX = cap
    }
    const report = await drainPageviews(redis)
    expect(report.dropped).toBeGreaterThanOrEqual(2)
    expect((await rowsFor()).some((r) => r.path === '/over')).toBe(false)
  })
})
