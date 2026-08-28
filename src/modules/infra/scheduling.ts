import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'

/**
 * §14.1 heartbeat-timeout sweep. A single repeatable job (not per-node) flips
 * nodes to `offline` once lastSeenAt goes stale, so the overview count and node
 * list reflect a killed agent without waiting on a read. Scheduled by the
 * scheduler-leader reconcile, same pattern as plan-15 scrape schedulers.
 */

const SCHEDULER_ID = 'infra-node-sweep'

export async function reconcileInfraSchedulers(): Promise<void> {
  // sweep at half the heartbeat timeout so a stale node is caught within ~1 timeout
  const every = Math.max(5_000, Math.floor(config.INFRA_HEARTBEAT_TIMEOUT_MS / 2))
  await getQueue('infra-node-sweep').upsertJobScheduler(
    SCHEDULER_ID,
    { every },
    { name: 'infra-node-sweep', data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() } } },
  )
}
