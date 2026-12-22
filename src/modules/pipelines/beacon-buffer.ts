import type { Redis } from 'ioredis'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { analyticsEvents } from '../../db/schema/pipelines.js'
import { newId } from '../../lib/ids.js'
import { createRedis } from '../../redis.js'

/**
 * P1 — buffered analytics beacon.
 *
 * The beacon used to INSERT one row per pageview inside the request. A busy site
 * then cost one Postgres round trip and one WAL record per visitor click, on the
 * same small pool every API route shares. Now the route RPUSHes the row onto a
 * Redis list (durable across API restarts, shared by every replica) and a worker
 * tick drains it in multi-row INSERTs.
 *
 *  - The list is capped (ANALYTICS_BEACON_BUFFER_MAX). Past the cap a pageview is
 *    dropped and counted, so a stalled worker costs analytics, never Redis RAM.
 *  - A drain moves a batch to a processing list before inserting it, so a worker
 *    that dies mid-insert replays that batch on the next tick. Each row carries
 *    its id from the beacon, so the replay is `ON CONFLICT DO NOTHING`.
 *  - Redis down → the beacon falls back to the direct INSERT it always did.
 */

const log = pino({ name: 'analytics-beacons', level: config.LOG_LEVEL })

export const BEACON_BUFFER_KEY = '{analytics:beacon}:buffer'
export const BEACON_PROCESSING_KEY = '{analytics:beacon}:processing'
export const BEACON_DROPPED_KEY = '{analytics:beacon}:dropped'

export type PageviewRow = typeof analyticsEvents.$inferInsert & { id: string; ts: string }

/** KEYS: buffer, dropped · ARGV: json, cap → 1 pushed / 0 dropped */
const PUSH_CAPPED = `
if redis.call('LLEN', KEYS[1]) >= tonumber(ARGV[2]) then
  redis.call('INCR', KEYS[2])
  return 0
end
redis.call('RPUSH', KEYS[1], ARGV[1])
return 1`

/**
 * KEYS: buffer, processing · ARGV: n → the batch now parked in `processing`.
 * A non-empty processing list is a batch an earlier drain never confirmed;
 * it is returned as-is instead of taking a new one.
 */
const TAKE_BATCH = `
local pending = redis.call('LRANGE', KEYS[2], 0, -1)
if #pending > 0 then return pending end
local n = tonumber(ARGV[1])
local items = redis.call('LRANGE', KEYS[1], 0, n - 1)
if #items == 0 then return items end
redis.call('LTRIM', KEYS[1], #items, -1)
redis.call('RPUSH', KEYS[2], unpack(items))
return items`

export function newPageview(row: Omit<PageviewRow, 'id' | 'ts'> & { ts?: string }): PageviewRow {
  return { ...row, id: newId(), ts: row.ts ?? new Date().toISOString() }
}

/**
 * Buffer one pageview. Returns 'buffered' | 'dropped' | 'direct' (Redis failed and
 * the row went straight to Postgres, as before this buffer existed).
 */
export async function bufferPageview(redis: Redis, row: PageviewRow): Promise<'buffered' | 'dropped' | 'direct'> {
  try {
    const pushed = await redis.eval(
      PUSH_CAPPED,
      2,
      BEACON_BUFFER_KEY,
      BEACON_DROPPED_KEY,
      JSON.stringify(row),
      String(config.ANALYTICS_BEACON_BUFFER_MAX),
    )
    return pushed === 1 ? 'buffered' : 'dropped'
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'beacon buffer unavailable — inserting directly')
    await db.insert(analyticsEvents).values(row).onConflictDoNothing()
    return 'direct'
  }
}

const parse = (raw: string): PageviewRow | null => {
  try {
    const row = JSON.parse(raw) as PageviewRow
    return row && typeof row.id === 'string' && typeof row.projectId === 'string' && typeof row.path === 'string'
      ? row
      : null
  } catch {
    return null
  }
}

export interface DrainReport {
  inserted: number
  malformed: number
  batches: number
  /** pageviews dropped at the cap since the previous drain */
  dropped: number
}

/** Drain the buffer: up to `maxBatches` multi-row INSERTs of `batchSize` rows. */
export async function drainPageviews(
  redis: Redis,
  opts: { batchSize?: number; maxBatches?: number } = {},
): Promise<DrainReport> {
  const batchSize = opts.batchSize ?? config.ANALYTICS_BEACON_BATCH
  const maxBatches = opts.maxBatches ?? 50
  const report: DrainReport = { inserted: 0, malformed: 0, batches: 0, dropped: 0 }

  for (let i = 0; i < maxBatches; i++) {
    const raw = (await redis.eval(TAKE_BATCH, 2, BEACON_BUFFER_KEY, BEACON_PROCESSING_KEY, String(batchSize))) as string[]
    if (raw.length === 0) break
    const rows: PageviewRow[] = []
    for (const item of raw) {
      const row = parse(item)
      if (row) rows.push(row)
      else report.malformed++
    }
    if (rows.length > 0) {
      // ids came from the beacon, so a batch replayed after a crash cannot double count
      const inserted = await db.insert(analyticsEvents).values(rows).onConflictDoNothing().returning({ id: analyticsEvents.id })
      report.inserted += inserted.length
    }
    // confirmed — only now does the batch leave Redis
    await redis.del(BEACON_PROCESSING_KEY)
    report.batches++
    if (raw.length < batchSize) break
  }

  const dropped = Number((await redis.getset(BEACON_DROPPED_KEY, '0').catch(() => '0')) ?? 0)
  report.dropped = dropped
  if (dropped > 0) log.warn({ dropped, cap: config.ANALYTICS_BEACON_BUFFER_MAX }, 'beacon buffer full — pageviews dropped')
  return report
}

/** worker-side connection — lazy, like the support sweep's */
let drainRedis: Redis | null = null
export function beaconDrainRedis(): Redis {
  if (!drainRedis) drainRedis = createRedis('analytics-beacons')
  return drainRedis
}

export function closeBeaconDrainRedis(): void {
  drainRedis?.disconnect()
  drainRedis = null
}
