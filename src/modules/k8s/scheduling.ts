import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { allClusters, probeClusterHealth } from './service.js'
import { syncClusterCache } from './watch.js'

/**
 * PLAN_5 K0/K1 background work: one health probe tick and one cache-sync tick,
 * both fleet-wide rather than per-cluster. Same reasoning as the §14.1 heartbeat
 * sweep and the P5 shedding tick — a single job that walks the table cannot drift
 * out of sync with the table, and adding a cluster needs no scheduler change.
 */

const HEALTH_SCHEDULER_ID = 'k8s-health-tick'
const SYNC_SCHEDULER_ID = 'k8s-cache-tick'

export async function reconcileK8sSchedulers(): Promise<void> {
  const queue = getQueue('k8s-sync')
  const meta = { workspaceId: 'system', enqueuedAt: new Date().toISOString() }
  await queue.upsertJobScheduler(
    HEALTH_SCHEDULER_ID,
    { every: config.K8S_HEALTH_INTERVAL_SECONDS * 1000 },
    { name: 'k8s-health', data: { meta, task: 'health' } },
  )
  await queue.upsertJobScheduler(
    SYNC_SCHEDULER_ID,
    { every: config.K8S_SYNC_INTERVAL_SECONDS * 1000 },
    { name: 'k8s-cache', data: { meta, task: 'cache' } },
  )
}

export interface TickResult {
  task: 'health' | 'cache'
  clusters: number
  failed: number
}

/**
 * A cluster that throws does not stop the walk. An unreachable cluster is the
 * normal case this tick exists to record — `probeClusterHealth` already writes the
 * failure as a snapshot, so only an unexpected error reaches the catch here.
 */
export async function runK8sTick(payload: QueuePayloads['k8s-sync']): Promise<TickResult> {
  const clusters = await allClusters()
  let failed = 0
  for (const cluster of clusters) {
    try {
      if (payload.task === 'health') await probeClusterHealth(cluster)
      else await syncClusterCache(cluster)
    } catch {
      failed += 1
    }
  }
  return { task: payload.task, clusters: clusters.length, failed }
}
