import { getQueue } from '../../queue/index.js'

/**
 * TRACKER_SYNC.md §7.6 — one fleet tick a minute. Which connectors are due is
 * decided inside the tick from each connector's own `pollMinutes`, so a
 * per-connector scheduler would only be a second copy of that list, kept less well
 * (the support retention sweep's reasoning).
 */

const SCHEDULER_ID = 'tracker-reconcile'
const TICK_MS = 60_000

export async function reconcileTrackerSchedulers(): Promise<void> {
  await getQueue('tracker-reconcile').upsertJobScheduler(
    SCHEDULER_ID,
    { every: TICK_MS },
    { name: SCHEDULER_ID, data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() } } },
  )
}
