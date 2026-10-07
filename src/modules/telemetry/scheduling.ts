import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'

/**
 * PLAN_7 T4 — the discovery flush schedule.
 *
 * One repeatable job for the whole fleet, not one per workspace: the job IS the
 * drain of a single Redis window that every workspace's ingest wrote into, so a
 * second scheduler would only race the first for the same key.
 */

const SCHEDULER_ID = 'telemetry-discovery'

export async function reconcileTelemetrySchedulers(): Promise<void> {
  await getQueue('telemetry-discovery').upsertJobScheduler(
    SCHEDULER_ID,
    { every: config.TELEMETRY_DISCOVERY_INTERVAL_MS },
    {
      name: SCHEDULER_ID,
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() } },
    },
  )
}

/** For a deployment whose discovery flush runs elsewhere (the Go telemetry worker). */
export async function removeTelemetrySchedulers(): Promise<void> {
  await getQueue('telemetry-discovery').removeJobScheduler(SCHEDULER_ID)
}
