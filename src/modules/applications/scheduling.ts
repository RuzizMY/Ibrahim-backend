import { pino } from 'pino'
import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'

const log = pino({ name: 'applications-scheduler', level: config.LOG_LEVEL })

/**
 * PLAN_6 A5 domain checks + A6 metric sampling.
 *
 * Two repeatable jobs on one queue, reconciled by the scheduler leader on boot,
 * exactly like `k8s-sync`. Per-row backoff lives inside each tick rather than in
 * a scheduler per row: apps, environments and domains are added and removed all
 * day, and a scheduler per row would drift the moment one delete missed cleanup.
 */

const DOMAIN_SCHEDULER_ID = 'app-domain-check'
const METRIC_SCHEDULER_ID = 'app-metric-sample'

export async function reconcileApplicationSchedulers(): Promise<void> {
  const queue = getQueue('app-domain-checks')
  await queue.upsertJobScheduler(
    DOMAIN_SCHEDULER_ID,
    { every: config.APP_DOMAIN_CHECK_INTERVAL_MS },
    {
      name: 'app-domain-check',
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() }, task: 'domains' },
    },
  )
  await queue.upsertJobScheduler(
    METRIC_SCHEDULER_ID,
    { every: config.APP_METRIC_SAMPLE_INTERVAL_MS },
    {
      name: 'app-metric-sample',
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() }, task: 'metrics' },
    },
  )
  log.info(
    {
      domainEveryMs: config.APP_DOMAIN_CHECK_INTERVAL_MS,
      metricEveryMs: config.APP_METRIC_SAMPLE_INTERVAL_MS,
    },
    'application schedulers reconciled',
  )
}

/** Ask for one check now — used after a domain is added or its record republished. */
export async function enqueueDomainCheck(workspaceId: string): Promise<void> {
  await getQueue('app-domain-checks').add('app-domain-check', {
    meta: { workspaceId, enqueuedAt: new Date().toISOString() },
    task: 'domains',
  })
}
