import type { Job } from 'bullmq'
import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { emitEvent } from '../../events/index.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { pingConnector, type Config as DriverConfig } from './drivers.js'
import { connectorSpec } from './registry.js'
import { loadSourceSecrets } from './service.js'

const log = pino({ name: 'health-checks', level: config.LOG_LEVEL })

/**
 * Background health check (§5.2): repeatable job per source, updates
 * status/status_message/last_checked_at. Failures update the row — they never
 * throw to callers or crash the worker (NFR 7.3).
 */
export async function processHealthCheck(job: Pick<Job<QueuePayloads['health-checks']>, 'data'>): Promise<void> {
  const { dataSourceId } = job.data
  try {
    const [source] = await db.select().from(dataSources).where(eq(dataSources.id, dataSourceId)).limit(1)
    if (!source) {
      await removeHealthSchedule(dataSourceId) // deleted since scheduling
      return
    }
    if (!connectorSpec(source.type)?.hasDriver) return // extensible types: no driver yet

    const secrets = await loadSourceSecrets(source.id)
    const result = await pingConnector(source.type, source.config as DriverConfig, secrets, { workspaceId: source.workspaceId, sourceId: source.id })
    const status = result.ok ? 'connected' : 'error'

    await db
      .update(dataSources)
      .set({ status, statusMessage: result.message, lastCheckedAt: new Date().toISOString() })
      .where(eq(dataSources.id, source.id))

    if (source.status !== status) {
      emitEvent({
        workspaceId: source.workspaceId,
        kind: 'connector.status_change',
        resourceType: 'data_source',
        resourceId: source.id,
        payload: { from: source.status, to: status, message: result.message },
      })
    }
  } catch (err) {
    // NFR 7.3 — a health check must never take anything down with it
    log.warn({ err: (err as Error).message, dataSourceId }, 'health check failed internally')
  }
}

const schedulerId = (sourceId: string) => `health:${sourceId}`

export async function upsertHealthSchedule(workspaceId: string, sourceId: string): Promise<void> {
  await getQueue('health-checks').upsertJobScheduler(
    schedulerId(sourceId),
    { every: config.HEALTH_CHECK_INTERVAL_MS },
    {
      name: 'health-check',
      data: { meta: { workspaceId, enqueuedAt: new Date().toISOString() }, dataSourceId: sourceId },
    },
  )
}

export async function removeHealthSchedule(sourceId: string): Promise<void> {
  await getQueue('health-checks').removeJobScheduler(schedulerId(sourceId))
}

/**
 * Scheduler-leader reconcile (§2.1): DB is source of truth — ensure every
 * source has a repeatable job and stale schedulers are removed.
 */
export async function reconcileHealthSchedulers(): Promise<void> {
  const rows = await db
    .select({ id: dataSources.id, workspaceId: dataSources.workspaceId })
    .from(dataSources)
  const wanted = new Map(rows.map((r) => [schedulerId(r.id), r]))

  const queue = getQueue('health-checks')
  const existing = await queue.getJobSchedulers()
  for (const scheduler of existing) {
    if (scheduler.key.startsWith('health:') && !wanted.has(scheduler.key)) {
      await queue.removeJobScheduler(scheduler.key)
    }
  }
  for (const row of rows) await upsertHealthSchedule(row.workspaceId, row.id)
  log.info({ sources: rows.length }, 'health schedulers reconciled')
}
