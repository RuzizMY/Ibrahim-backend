import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'

/**
 * PLAN_2 P5 — one repeatable fleet tick, not one scheduler per node. The
 * controller's own dwell and sustain timers do the per-node pacing, so a single
 * job that walks the enabled nodes is both cheaper and impossible to get out of
 * sync with the DB (same pattern as the §14.1 heartbeat sweep).
 */

const SCHEDULER_ID = 'shedding-tick'

export async function reconcileSheddingSchedulers(): Promise<void> {
  await getQueue('shedding-ticks').upsertJobScheduler(
    SCHEDULER_ID,
    { every: config.SHEDDING_TICK_SECONDS * 1000 },
    { name: 'shedding-tick', data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() } } },
  )
}
