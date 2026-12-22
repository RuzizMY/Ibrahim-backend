import { and, asc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { v7 as newId } from 'uuid'
import { db } from '../../db/index.js'
import { workflowPools } from '../../db/schema/workflows.js'
import { errors } from '../../lib/errors.js'
import type { PoolInput } from './schemas.js'

/**
 * WORKFLOW_DAG W4 — named concurrency pools.
 *
 * A pool is the throttle in front of a shared thing: a connector's connection
 * limit, a rate-limited third-party API, the one box with four GPUs. It is
 * workspace-wide (§11 open question 4) because the thing being protected is
 * shared across workflows — a per-workflow limit cannot say "at most 4 queries
 * against this warehouse, no matter who asks".
 *
 * The slot itself is a Redis sorted set of LEASES, scored by expiry:
 *
 *   ZREMRANGEBYSCORE   drop leases whose holder died (crash safety, no reaper)
 *   ZCARD < slots      capacity check
 *   ZADD               take the slot
 *
 * Leases expire rather than being reference-counted, so a worker that is SIGKILLed
 * mid-task returns its slots by itself within the lease TTL. A long task renews.
 */

export type PoolRow = typeof workflowPools.$inferSelect

const poolKey = (workspaceId: string, name: string): string => `wf:pool:${workspaceId}:${name}`

/** Renewed at half this while the task runs; a dead holder frees its slot after it. */
export const LEASE_TTL_MS = 120_000
const RENEW_EVERY_MS = LEASE_TTL_MS / 2
const POLL_MS = 250

export interface PoolLease {
  release(): Promise<void>
}

const NOOP_LEASE: PoolLease = { release: async () => {} }

export interface AcquireArgs {
  redis: Redis
  workspaceId: string
  /** pool NAME as written on the task; an unknown name is not a silent free pass */
  name: string
  /** give up after this long and let the caller decide (default: wait forever) */
  waitMs?: number
  /** stop waiting when the run is canceled */
  isCanceled?: () => boolean
  /** called once when the task actually starts waiting — the runner logs it */
  onWait?: (slots: number) => void
}

/**
 * Take a slot, waiting if the pool is full. Returns null when the wait budget
 * elapsed or the run was canceled — the caller decides whether that is an error
 * or a skip, because "the pool was busy" is not the same failure as "the task
 * threw".
 */
export async function acquireSlot(args: AcquireArgs): Promise<PoolLease | null> {
  const pool = await loadPoolByName(args.workspaceId, args.name)
  if (!pool) {
    throw errors.badRequest('unknown_pool', `no concurrency pool named "${args.name}" in this workspace`)
  }
  const key = poolKey(args.workspaceId, pool.name)
  const leaseId = newId()
  const deadline = args.waitMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + args.waitMs
  let waited = false

  for (;;) {
    if (args.isCanceled?.()) return null
    const now = Date.now()
    await args.redis.zremrangebyscore(key, '-inf', now)
    const held = await args.redis.zcard(key)
    if (held < pool.slots) {
      await args.redis.zadd(key, now + LEASE_TTL_MS, leaseId)
      // re-check after taking it: two workers can both see `held < slots` at once,
      // and the loser gives its lease straight back rather than overfilling
      const after = await args.redis.zcard(key)
      if (after <= pool.slots) {
        // the key must not outlive its leases if the workspace goes quiet
        await args.redis.pexpire(key, LEASE_TTL_MS * 4)
        return makeLease(args.redis, key, leaseId)
      }
      const rank = await args.redis.zrank(key, leaseId)
      if (rank !== null && rank < pool.slots) {
        await args.redis.pexpire(key, LEASE_TTL_MS * 4)
        return makeLease(args.redis, key, leaseId)
      }
      await args.redis.zrem(key, leaseId)
    }
    if (!waited) {
      waited = true
      args.onWait?.(pool.slots)
    }
    if (Date.now() + POLL_MS > deadline) return null
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

function makeLease(redis: Redis, key: string, leaseId: string): PoolLease {
  const renew = setInterval(() => {
    void redis.zadd(key, Date.now() + LEASE_TTL_MS, leaseId).catch(() => {})
  }, RENEW_EVERY_MS)
  renew.unref?.()
  let released = false
  return {
    async release() {
      if (released) return
      released = true
      clearInterval(renew)
      await redis.zrem(key, leaseId).catch(() => {})
    },
  }
}

/** Live occupancy — what the pools table in the UI shows next to the capacity. */
export async function poolUsage(redis: Redis, workspaceId: string, name: string): Promise<number> {
  const key = poolKey(workspaceId, name)
  await redis.zremrangebyscore(key, '-inf', Date.now()).catch(() => {})
  return redis.zcard(key).catch(() => 0)
}

// ---- CRUD ---------------------------------------------------------------------

export async function listPools(workspaceId: string): Promise<PoolRow[]> {
  return db
    .select()
    .from(workflowPools)
    .where(eq(workflowPools.workspaceId, workspaceId))
    .orderBy(asc(workflowPools.name))
}

export async function loadPoolByName(workspaceId: string, name: string): Promise<PoolRow | null> {
  const [row] = await db
    .select()
    .from(workflowPools)
    .where(and(eq(workflowPools.workspaceId, workspaceId), eq(workflowPools.name, name)))
    .limit(1)
  return row ?? null
}

export async function loadPool(workspaceId: string, id: string): Promise<PoolRow> {
  const [row] = await db
    .select()
    .from(workflowPools)
    .where(and(eq(workflowPools.workspaceId, workspaceId), eq(workflowPools.id, id)))
    .limit(1)
  if (!row) throw errors.notFound('pool', id)
  return row
}

export async function createPool(workspaceId: string, input: PoolInput): Promise<PoolRow> {
  if (await loadPoolByName(workspaceId, input.name)) {
    throw errors.conflict('pool_exists', `a pool named "${input.name}" already exists`)
  }
  const [row] = await db
    .insert(workflowPools)
    .values({ workspaceId, name: input.name, slots: input.slots, description: input.description })
    .returning()
  if (!row) throw errors.internal('pool insert failed')
  return row
}

/**
 * Renaming a pool moves its slot key too — otherwise the tasks currently holding
 * leases would be counted against nothing and the new name would start empty
 * while the old one stayed occupied.
 */
export async function updatePool(
  redis: Redis,
  workspaceId: string,
  id: string,
  patch: Partial<PoolInput>,
): Promise<PoolRow> {
  const existing = await loadPool(workspaceId, id)
  if (patch.name && patch.name !== existing.name) {
    if (await loadPoolByName(workspaceId, patch.name)) {
      throw errors.conflict('pool_exists', `a pool named "${patch.name}" already exists`)
    }
    await redis
      .rename(poolKey(workspaceId, existing.name), poolKey(workspaceId, patch.name))
      .catch(() => {}) // no key = no live leases = nothing to move
  }
  const [row] = await db
    .update(workflowPools)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.slots !== undefined ? { slots: patch.slots } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
    })
    .where(and(eq(workflowPools.id, id), eq(workflowPools.workspaceId, workspaceId)))
    .returning()
  return row ?? existing
}

export async function deletePool(redis: Redis, workspaceId: string, id: string): Promise<PoolRow> {
  const row = await loadPool(workspaceId, id)
  await db.delete(workflowPools).where(and(eq(workflowPools.id, id), eq(workflowPools.workspaceId, workspaceId)))
  await redis.del(poolKey(workspaceId, row.name)).catch(() => {})
  return row
}

/**
 * Which pool names a graph references that do not exist. Checked on write so a
 * missing pool is a save-time error in the builder, not a run-time failure at
 * 3am — the task would otherwise be admitted against a pool nobody created.
 */
export async function unknownPools(workspaceId: string, names: string[]): Promise<string[]> {
  const wanted = [...new Set(names)]
  if (wanted.length === 0) return []
  const existing = new Set((await listPools(workspaceId)).map((p) => p.name))
  return wanted.filter((n) => !existing.has(n))
}
