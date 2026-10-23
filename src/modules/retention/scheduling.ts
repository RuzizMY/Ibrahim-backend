import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'

/**
 * P1 — repeatable jobs for platform housekeeping:
 *  - `platform-retention`: the bounded-batch Postgres retention sweep (daily by default);
 *  - `analytics-beacons`: drains the buffered pageview list every few seconds.
 * Both are fleet-wide, so one scheduler each — never one per workspace.
 */

const RETENTION_SCHEDULER_ID = 'platform-retention'
const BEACON_SCHEDULER_ID = 'analytics-beacon-drain'

const meta = () => ({ workspaceId: 'system', enqueuedAt: new Date().toISOString() })

export async function reconcilePlatformSchedulers(): Promise<void> {
  await getQueue('platform-retention').upsertJobScheduler(
    RETENTION_SCHEDULER_ID,
    { every: config.RETENTION_INTERVAL_MS },
    { name: RETENTION_SCHEDULER_ID, data: { meta: meta() } },
  )
  await getQueue('analytics-beacons').upsertJobScheduler(
    BEACON_SCHEDULER_ID,
    { every: config.ANALYTICS_BEACON_FLUSH_MS },
    {
      name: BEACON_SCHEDULER_ID,
      data: { meta: meta() },
      // a tick every few seconds must not pile thousands of finished jobs into Redis
      opts: { removeOnComplete: { count: 10 }, removeOnFail: { count: 50 } },
    },
  )
}
